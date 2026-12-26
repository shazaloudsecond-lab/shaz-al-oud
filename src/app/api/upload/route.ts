import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { deleteFromCloudinary } from "@/lib/cloudinary";
import { buildR2Key, deleteFromR2, isR2Url, uploadToR2 } from "@/lib/r2";

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const folder = (formData.get("folder") as string | null) || "images";

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    const arrayBuffer = await file.arrayBuffer();
    const inputBuffer = Buffer.from(arrayBuffer);

    const mimeType = (file.type || "").toLowerCase();
    const isSvg = mimeType === "image/svg+xml" || /\.svg$/i.test(file.name);
    const isGif = mimeType === "image/gif" || /\.gif$/i.test(file.name);

    let outputBuffer: Buffer = inputBuffer;
    let outputContentType = mimeType || "application/octet-stream";
    let outputExt = file.name.split(".").pop()?.toLowerCase() || "webp";

    if (!isSvg && !isGif) {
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
        outputContentType = "image/webp";
        outputExt = "webp";
      } catch (sharpErr) {
        // Fallback to original buffer if sharp cannot decode this format
        console.warn("Sharp optimization skipped, uploading original:", sharpErr);
      }
    }

    const key = buildR2Key(folder, file.name || "image", outputExt);
    const uploaded = await uploadToR2({
      buffer: outputBuffer,
      key,
      contentType: outputContentType,
    });

    return NextResponse.json({
      url: uploaded.url,
      public_id: uploaded.key,
    });
  } catch (error: any) {
    console.error("R2 upload error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to upload image" },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { url, urls, public_id } = body;

    const targets: string[] = [];
    if (url && typeof url === "string") targets.push(url);
    if (public_id && typeof public_id === "string") targets.push(public_id);
    if (Array.isArray(urls)) {
      urls.forEach((u) => {
        if (u && typeof u === "string") targets.push(u);
      });
    }

    if (targets.length === 0) {
      return NextResponse.json(
        { error: "No asset URL or key provided for deletion" },
        { status: 400 }
      );
    }

    const results = await Promise.all(
      targets.map(async (target) => {
        if (isR2Url(target)) {
          return deleteFromR2(target);
        }
        if (
          target.includes("cloudinary.com") &&
          process.env.CLOUDINARY_API_KEY &&
          process.env.CLOUDINARY_API_SECRET
        ) {
          return deleteFromCloudinary(target);
        }
        return { success: true };
      })
    );

    const allSuccessful = results.every((r) => r.success);

    return NextResponse.json({
      success: allSuccessful,
      results,
    });
  } catch (error: any) {
    console.error("Media deletion error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to delete media asset" },
      { status: 500 }
    );
  }
}
