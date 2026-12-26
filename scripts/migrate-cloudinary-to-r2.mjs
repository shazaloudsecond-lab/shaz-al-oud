#!/usr/bin/env node
/**
 * Safe, zero-downtime Cloudinary -> Cloudflare R2 migration script.
 *
 * Usage:
 *   node scripts/migrate-cloudinary-to-r2.mjs --dry-run
 *   node scripts/migrate-cloudinary-to-r2.mjs
 *   node scripts/migrate-cloudinary-to-r2.mjs --rollback scripts/migration-backup-XXXX.json
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { createClient } from "@supabase/supabase-js";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { v2 as cloudinary } from "cloudinary";
import sharp from "sharp";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const TABLES = [
  "products",
  "categories",
  "hero_section",
  "featured_banner",
  "full_banner",
  "promo_banners",
  "promotional_banners",
  "badges",
  "newsletter_config",
  "vision_section",
  "about_section",
  "about_section_two",
  "about_section_three",
  "about_section_four",
  "product_slider_config",
  "product_slider_items",
  "admin_settings",
];

function loadEnvFile(filename) {
  const fullPath = path.join(ROOT_DIR, filename);
  if (!fs.existsSync(fullPath)) return;
  const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(".env.local");
loadEnvFile(".env");

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const TEST_ONE = args.includes("--test-one");
const ROLLBACK_INDEX = args.indexOf("--rollback");
const ROLLBACK_FILE = ROLLBACK_INDEX !== -1 ? args[ROLLBACK_INDEX + 1] : null;
const LOCAL_DIR_INDEX = args.indexOf("--local-dir");
const LOCAL_DIR = LOCAL_DIR_INDEX !== -1 ? args[LOCAL_DIR_INDEX + 1] : null;

const HAS_CLOUDINARY_CREDS = Boolean(
  process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
);

if (HAS_CLOUDINARY_CREDS) {
  cloudinary.config({
    cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error(
    "\n[ERROR] Missing Supabase credentials in .env.local:\n" +
      "  - NEXT_PUBLIC_SUPABASE_URL\n" +
      "  - SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)\n" +
      "\nCopy them from Vercel -> Project Settings -> Environment Variables into .env.local and re-run.\n"
  );
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
});

if (ROLLBACK_FILE) {
  await runRollback(ROLLBACK_FILE);
  process.exit(0);
}

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME;
const R2_PUBLIC_URL = process.env.R2_PUBLIC_URL?.replace(/\/+$/, "");

if (
  !R2_ACCOUNT_ID ||
  !R2_ACCESS_KEY_ID ||
  !R2_SECRET_ACCESS_KEY ||
  !R2_BUCKET_NAME ||
  !R2_PUBLIC_URL
) {
  console.error(
    "\n[ERROR] Missing Cloudflare R2 credentials in .env.local:\n" +
      "  R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL\n"
  );
  process.exit(1);
}

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

const CLOUDINARY_URL_REGEX =
  /https?:\/\/res\.cloudinary\.com\/[^\s"'<>\\)]+/gi;

function collectCloudinaryUrls(value, outSet) {
  if (typeof value === "string") {
    const matches = value.match(CLOUDINARY_URL_REGEX);
    if (matches) {
      for (const m of matches) outSet.add(m);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCloudinaryUrls(item, outSet);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectCloudinaryUrls(v, outSet);
  }
}

function replaceUrlsDeep(value, urlMap) {
  if (typeof value === "string") {
    let changed = false;
    const next = value.replace(CLOUDINARY_URL_REGEX, (match) => {
      if (urlMap.has(match)) {
        changed = true;
        return urlMap.get(match);
      }
      return match;
    });
    return { value: next, changed };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = replaceUrlsDeep(item, urlMap);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: next, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      const res = replaceUrlsDeep(v, urlMap);
      if (res.changed) changed = true;
      next[k] = res.value;
    }
    return { value: next, changed };
  }
  return { value, changed: false };
}

function buildMigratedKey(cloudinaryUrl, ext) {
  const hash = crypto
    .createHash("sha1")
    .update(cloudinaryUrl)
    .digest("hex")
    .slice(0, 10);

  const isVideo =
    cloudinaryUrl.includes("/video/upload/") ||
    /\.(mp4|mov|webm|avi|mkv)(\?.*)?$/i.test(cloudinaryUrl);

  let baseName = "asset";
  try {
    const parsed = new URL(cloudinaryUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1] || "asset";
    baseName = last
      .replace(/\.[^/.]+$/, "")
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 50) || "asset";
  } catch {
    // keep default
  }

  const folder = isVideo ? "migrated/videos" : "migrated/images";
  return `${folder}/${baseName}-${hash}.${ext}`;
}

function buildLocalFileIndex(dirPath) {
  const index = new Map();
  if (!dirPath) return index;
  const root = path.isAbsolute(dirPath) ? dirPath : path.join(ROOT_DIR, dirPath);
  if (!fs.existsSync(root)) {
    console.error(`[ERROR] Local directory not found: ${root}`);
    process.exit(1);
  }
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const lower = entry.name.toLowerCase();
        const baseNoExt = lower.replace(/\.[^/.]+$/, "");
        index.set(lower, full);
        if (!index.has(baseNoExt)) index.set(baseNoExt, full);
      }
    }
  }
  walk(root);
  return index;
}

const LOCAL_FILE_INDEX = buildLocalFileIndex(LOCAL_DIR);

function parseCloudinaryUrl(cloudinaryUrl) {
  const isVideo =
    cloudinaryUrl.includes("/video/upload/") ||
    /\.(mp4|mov|webm|avi|mkv)(\?.*)?$/i.test(cloudinaryUrl);
  const resourceType = isVideo ? "video" : "image";
  const match = cloudinaryUrl.match(
    /\/upload\/(?:v\d+\/)?(.+?)(?:\.([a-zA-Z0-9]+))?(?:\?.*)?$/
  );
  if (!match) return null;
  const publicId = decodeURIComponent(match[1]);
  const format = (match[2] || (isVideo ? "mp4" : "jpg")).toLowerCase();
  return { publicId, format, resourceType };
}

async function fetchAssetBuffer(cloudinaryUrl) {
  // 1. Local exported folder mode (if --local-dir is given)
  if (LOCAL_DIR) {
    const parsed = parseCloudinaryUrl(cloudinaryUrl);
    const filename = parsed
      ? path.basename(parsed.publicId).toLowerCase()
      : "";
    const withExt = parsed ? `${filename}.${parsed.format}` : "";
    const localPath =
      LOCAL_FILE_INDEX.get(withExt) || LOCAL_FILE_INDEX.get(filename);
    if (!localPath) {
      throw new Error(`File "${withExt || filename}" not found in ${LOCAL_DIR}`);
    }
    const buf = fs.readFileSync(localPath);
    return { buffer: buf, contentType: "" };
  }

  // 2. Try Cloudinary authenticated private_download_url API first if creds are set
  if (HAS_CLOUDINARY_CREDS) {
    const parsed = parseCloudinaryUrl(cloudinaryUrl);
    if (parsed) {
      const signedUrl = cloudinary.utils.private_download_url(
        parsed.publicId,
        parsed.format,
        {
          resource_type: parsed.resourceType,
          type: "upload",
        }
      );
      const signedRes = await fetch(signedUrl);
      if (signedRes.ok) {
        return {
          buffer: Buffer.from(await signedRes.arrayBuffer()),
          contentType: (signedRes.headers.get("content-type") || "").toLowerCase(),
        };
      }
      // Keep status for diagnostics if public fallback also fails
      const signedStatus = signedRes.status;
      const pubRes = await fetch(cloudinaryUrl);
      if (pubRes.ok) {
        return {
          buffer: Buffer.from(await pubRes.arrayBuffer()),
          contentType: (pubRes.headers.get("content-type") || "").toLowerCase(),
        };
      }
      throw new Error(
        `Signed API HTTP ${signedStatus}, public URL HTTP ${pubRes.status} for ${parsed.publicId}.${parsed.format}`
      );
    }
  }

  // 3. Fallback to direct public fetch
  const res = await fetch(cloudinaryUrl);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${cloudinaryUrl}`);
  }
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    contentType: (res.headers.get("content-type") || "").toLowerCase(),
  };
}

async function migrateAsset(cloudinaryUrl) {
  const { buffer: inputBuffer, contentType: contentTypeHeader } =
    await fetchAssetBuffer(cloudinaryUrl);

  const isVideo =
    cloudinaryUrl.includes("/video/upload/") ||
    contentTypeHeader.startsWith("video/") ||
    /\.(mp4|mov|webm|avi|mkv)(\?.*)?$/i.test(cloudinaryUrl);

  const isSvg =
    contentTypeHeader.includes("svg") || /\.svg(\?.*)?$/i.test(cloudinaryUrl);
  const isGif =
    contentTypeHeader.includes("gif") || /\.gif(\?.*)?$/i.test(cloudinaryUrl);

  let outputBuffer = inputBuffer;
  let outputContentType = contentTypeHeader || "application/octet-stream";
  let ext = "bin";

  if (isVideo) {
    const extMatch = cloudinaryUrl.match(/\.([a-z0-9]+)(?:\?|$)/i);
    ext = extMatch ? extMatch[1].toLowerCase() : "mp4";
    if (!outputContentType.startsWith("video/")) {
      outputContentType = `video/${ext === "mov" ? "quicktime" : ext}`;
    }
  } else if (isSvg) {
    ext = "svg";
    outputContentType = "image/svg+xml";
  } else if (isGif) {
    ext = "gif";
    outputContentType = "image/gif";
  } else {
    try {
      outputBuffer = await sharp(inputBuffer)
        .rotate()
        .resize({
          width: 1920,
          height: 1920,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: 82 })
        .toBuffer();
      ext = "webp";
      outputContentType = "image/webp";
    } catch {
      const extMatch = cloudinaryUrl.match(/\.([a-z0-9]+)(?:\?|$)/i);
      ext = extMatch ? extMatch[1].toLowerCase() : "jpg";
    }
  }

  const key = buildMigratedKey(cloudinaryUrl, ext);

  await r2.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      Body: outputBuffer,
      ContentType: outputContentType,
      CacheControl: "public, max-age=31536000, immutable",
    })
  );

  const publicUrl = `${R2_PUBLIC_URL}/${key}`;

  // Verify the uploaded file is publicly accessible before updating DB
  const verify = await fetch(publicUrl, { method: "HEAD" });
  if (!verify.ok) {
    throw new Error(
      `Uploaded to R2 (${key}), but public URL check failed with HTTP ${verify.status}: ${publicUrl}`
    );
  }

  return {
    publicUrl,
    key,
    originalBytes: inputBuffer.length,
    optimizedBytes: outputBuffer.length,
  };
}

async function runRollback(backupPath) {
  const fullPath = path.isAbsolute(backupPath)
    ? backupPath
    : path.join(ROOT_DIR, backupPath);

  if (!fs.existsSync(fullPath)) {
    console.error(`[ERROR] Backup file not found: ${fullPath}`);
    process.exit(1);
  }

  const backup = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  console.log(`\nRolling back ${backup.rows.length} updated rows...\n`);

  for (const item of backup.rows) {
    const { error } = await supabase
      .from(item.table)
      .update(item.originalColumns)
      .eq("id", item.id);

    if (error) {
      console.error(`  [FAIL] ${item.table} (id=${item.id}): ${error.message}`);
    } else {
      console.log(`  [RESTORED] ${item.table} (id=${item.id})`);
    }
  }
  console.log("\nRollback complete.\n");
}

async function main() {
  console.log(
    `\n=== Cloudinary -> Cloudflare R2 Migration ${DRY_RUN ? "(DRY RUN)" : "(LIVE)"} ===\n`
  );

  const uniqueUrls = new Set();
  const tableRows = [];

  for (const table of TABLES) {
    const { data, error } = await supabase.from(table).select("*");
    if (error) {
      console.log(`  [SKIP] Table "${table}": ${error.message}`);
      continue;
    }
    if (!data || data.length === 0) continue;

    let tableCount = 0;
    for (const row of data) {
      const rowUrls = new Set();
      collectCloudinaryUrls(row, rowUrls);
      if (rowUrls.size > 0) {
        tableCount += rowUrls.size;
        for (const u of rowUrls) uniqueUrls.add(u);
        tableRows.push({ table, row });
      }
    }

    if (tableCount > 0) {
      console.log(
        `  [FOUND] Table "${table}": ${tableCount} Cloudinary URL reference(s)`
      );
    }
  }

  console.log(
    `\nTotal unique Cloudinary assets found: ${uniqueUrls.size} across ${tableRows.length} database rows.\n`
  );

  if (uniqueUrls.size === 0) {
    console.log("Nothing to migrate! All URLs are already off Cloudinary.");
    return;
  }

  if (DRY_RUN) {
    console.log("Dry run URLs:");
    for (const u of uniqueUrls) console.log(`  - ${u}`);
    console.log(
      "\nDry run complete. Run without --dry-run to perform the live migration.\n"
    );
    return;
  }

  if (TEST_ONE) {
    const firstUrl = uniqueUrls.values().next().value;
    console.log(`Testing download + R2 upload on 1 asset:\n  ${firstUrl}`);
    const result = await migrateAsset(firstUrl);
    console.log("SUCCESS!", result);
    return;
  }

  const urlMap = new Map();
  const failedUrls = [];
  let totalOriginalBytes = 0;
  let totalOptimizedBytes = 0;
  let completed = 0;

  const urlList = Array.from(uniqueUrls);
  const CONCURRENCY = 6;
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < urlList.length) {
      const currentIdx = nextIdx++;
      const url = urlList[currentIdx];
      try {
        const result = await migrateAsset(url);
        urlMap.set(url, result.publicUrl);
        totalOriginalBytes += result.originalBytes;
        totalOptimizedBytes += result.optimizedBytes;
        completed++;
        const origKB = Math.round(result.originalBytes / 1024);
        const optKB = Math.round(result.optimizedBytes / 1024);
        console.log(
          `  [${completed}/${urlList.length}] OK (${origKB} KB -> ${optKB} KB) ${url.slice(-45)}`
        );
      } catch (err) {
        completed++;
        failedUrls.push({ url, error: err?.message || String(err) });
        console.log(
          `  [${completed}/${urlList.length}] FAILED (${err?.message || err})`
        );
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  const backupRows = [];
  let updatedRowCount = 0;

  console.log("\nUpdating Supabase rows...");

  for (const { table, row } of tableRows) {
    if (!row.id) {
      console.warn(`  [WARN] Row in "${table}" has no "id" column, skipping.`);
      continue;
    }

    const updatedColumns = {};
    const originalColumns = {};

    for (const [col, val] of Object.entries(row)) {
      if (col === "id") continue;
      const replaced = replaceUrlsDeep(val, urlMap);
      if (replaced.changed) {
        originalColumns[col] = val;
        updatedColumns[col] = replaced.value;
      }
    }

    if (Object.keys(updatedColumns).length === 0) continue;

    backupRows.push({ table, id: row.id, originalColumns, updatedColumns });

    const { error } = await supabase
      .from(table)
      .update(updatedColumns)
      .eq("id", row.id);

    if (error) {
      console.error(`  [DB FAIL] ${table} (id=${row.id}): ${error.message}`);
    } else {
      updatedRowCount++;
      console.log(`  [UPDATED] ${table} (id=${row.id})`);
    }
  }

  const backupFilename = `migration-backup-${Date.now()}.json`;
  const backupPath = path.join(__dirname, backupFilename);
  fs.writeFileSync(
    backupPath,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        urlMap: Object.fromEntries(urlMap),
        failedUrls,
        rows: backupRows,
      },
      null,
      2
    ),
    "utf8"
  );

  const origMB = (totalOriginalBytes / (1024 * 1024)).toFixed(2);
  const optMB = (totalOptimizedBytes / (1024 * 1024)).toFixed(2);

  console.log("\n=== Migration Summary ===");
  console.log(`  Assets migrated : ${urlMap.size} / ${uniqueUrls.size}`);
  console.log(`  Assets failed   : ${failedUrls.length}`);
  console.log(`  DB rows updated : ${updatedRowCount}`);
  console.log(`  Size saved      : ${origMB} MB -> ${optMB} MB`);
  console.log(`  Backup saved to : scripts/${backupFilename}`);
  console.log(
    `  Rollback cmd    : node scripts/migrate-cloudinary-to-r2.mjs --rollback scripts/${backupFilename}\n`
  );
}

main().catch((err) => {
  console.error("\nMigration crashed:", err);
  process.exit(1);
});
