/**
 * Client-side helper to delete images or videos from Cloudflare R2 or legacy Cloudinary via /api/upload DELETE route.
 */
export async function deleteCloudinaryAsset(
  urlOrUrls: string | string[] | null | undefined
): Promise<boolean> {
  try {
    if (!urlOrUrls) return true;

    const rawList = Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls];
    const validUrls = rawList
      .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      .map((u) => u.trim());

    // Send managed media assets (Cloudflare R2, custom media domains, or legacy Cloudinary)
    const managedAssets = validUrls.filter(
      (u) =>
        u.includes(".r2.dev/") ||
        u.includes(".r2.cloudflarestorage.com/") ||
        u.includes("cloudinary.com") ||
        (!u.startsWith("http://") && !u.startsWith("https://") && u.includes("/"))
    );

    if (managedAssets.length === 0) return true;

    const res = await fetch("/api/upload", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: managedAssets }),
    });

    if (!res.ok) {
      console.warn("Media delete request responded with status:", res.status);
      return false;
    }

    const data = await res.json();
    return !!data.success;
  } catch (err) {
    console.error("Failed to delete media asset:", err);
    return false;
  }
}
