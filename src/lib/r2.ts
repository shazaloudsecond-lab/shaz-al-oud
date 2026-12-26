import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import crypto from "crypto";

let cachedClient: S3Client | null = null;

function getR2Client(): S3Client {
  if (cachedClient) return cachedClient;

  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "Missing Cloudflare R2 credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)."
    );
  }

  cachedClient = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });

  return cachedClient;
}

export function getR2BucketName(): string {
  const bucket = process.env.R2_BUCKET_NAME;
  if (!bucket) {
    throw new Error("Missing R2_BUCKET_NAME environment variable.");
  }
  return bucket;
}

export function getR2PublicUrl(): string {
  const publicUrl = process.env.R2_PUBLIC_URL;
  if (!publicUrl) {
    throw new Error("Missing R2_PUBLIC_URL environment variable.");
  }
  return publicUrl.replace(/\/+$/, "");
}

export function sanitizeFilename(name: string): string {
  const base = name.replace(/\.[^/.]+$/, "");
  const cleaned = base
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return cleaned || "file";
}

export function buildR2Key(folder: string, originalName: string, ext: string): string {
  const cleanFolder = folder.replace(/^\/+|\/+$/g, "");
  const unique = crypto.randomBytes(6).toString("hex");
  const safeBase = sanitizeFilename(originalName);
  const cleanExt = ext.replace(/^\.+/, "").toLowerCase();
  return `${cleanFolder}/${Date.now()}-${unique}-${safeBase}.${cleanExt}`;
}

export async function uploadToR2(params: {
  buffer: Buffer;
  key: string;
  contentType: string;
}): Promise<{ url: string; key: string }> {
  const client = getR2Client();
  const bucket = getR2BucketName();
  const publicUrl = getR2PublicUrl();

  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: params.key,
      Body: params.buffer,
      ContentType: params.contentType,
      CacheControl: "public, max-age=31536000, immutable",
    })
  );

  return {
    url: `${publicUrl}/${params.key}`,
    key: params.key,
  };
}

export function isR2Url(urlOrKey: string): boolean {
  if (!urlOrKey || typeof urlOrKey !== "string") return false;
  const trimmed = urlOrKey.trim();
  const configuredPublic = process.env.R2_PUBLIC_URL?.replace(/\/+$/, "");

  if (configuredPublic && trimmed.startsWith(`${configuredPublic}/`)) {
    return true;
  }

  return (
    /^https:\/\/pub-[a-z0-9]+\.r2\.dev\//i.test(trimmed) ||
    trimmed.includes(".r2.cloudflarestorage.com/")
  );
}

export function extractR2Key(urlOrKey: string): string | null {
  if (!urlOrKey || typeof urlOrKey !== "string") return null;
  const trimmed = urlOrKey.trim();
  if (!trimmed) return null;

  const configuredPublic = process.env.R2_PUBLIC_URL?.replace(/\/+$/, "");
  if (configuredPublic && trimmed.startsWith(`${configuredPublic}/`)) {
    const rawKey = trimmed.slice(configuredPublic.length + 1).split("?")[0];
    return decodeURIComponent(rawKey);
  }

  if (
    /^https:\/\/pub-[a-z0-9]+\.r2\.dev\//i.test(trimmed) ||
    trimmed.includes(".r2.cloudflarestorage.com/")
  ) {
    try {
      const parsed = new URL(trimmed);
      let key = parsed.pathname.replace(/^\/+/, "");
      const bucket = process.env.R2_BUCKET_NAME;
      if (
        bucket &&
        trimmed.includes(".r2.cloudflarestorage.com/") &&
        key.startsWith(`${bucket}/`)
      ) {
        key = key.slice(bucket.length + 1);
      }
      return key ? decodeURIComponent(key) : null;
    } catch {
      return null;
    }
  }

  return null;
}

export async function deleteFromR2(
  urlOrKey: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const key = extractR2Key(urlOrKey);
    if (!key) {
      return { success: false, error: "Not a valid R2 asset URL" };
    }

    const client = getR2Client();
    const bucket = getR2BucketName();

    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      })
    );

    return { success: true };
  } catch (err: any) {
    console.error("Error deleting from R2:", err);
    return { success: false, error: err?.message || "R2 deletion failed" };
  }
}
