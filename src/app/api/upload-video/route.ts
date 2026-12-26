import { NextRequest, NextResponse } from "next/server";
import { buildR2Key, uploadToR2 } from "@/lib/r2";

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const ext = file.name.split(".").pop()?.toLowerCase() || "mp4";
    const contentType = file.type || "video/mp4";
    const key = buildR2Key("videos", file.name || "video", ext);

    const uploaded = await uploadToR2({
      buffer,
      key,
      contentType,
    });

    return NextResponse.json({
      url: uploaded.url,
      public_id: uploaded.key,
    });
  } catch (error: any) {
    console.error("R2 video upload error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to upload video" },
      { status: 500 }
    );
  }
}
