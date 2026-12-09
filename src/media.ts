import manifest from "../packages/contracts/media-manifest.json";
export type ImageRef = { id: string; sha256: string; display_sha256: string };
export type ImagePreview = { id: string; title: string; url: string; previewUrl: string; sourceUrl: string; aspectRatio?: string; citedRanks: number[] };
type Asset = { id: string; sha256: string; display_sha256: string; title: string; display_path: string; preview_path: string; source_url: string; preview_aspect_ratio?: string };
type MediaManifest = { images: Record<string, Asset>; variants?: Record<string, Asset> };
export function imagePreviews(refs: ImageRef[], rank: number, catalog: MediaManifest = manifest): ImagePreview[] {
  const assets = catalog.images;
  const variants = catalog.variants || {};
  return refs.flatMap(ref => {
    const asset = variants[`${ref.id}:${ref.sha256}:${ref.display_sha256}`] || assets[ref.id];
    if (!asset || ref.sha256 !== asset.sha256 || ref.display_sha256 !== asset.display_sha256 ||
      !/^\/corpus-assets\/[a-z0-9-]+\/[a-f0-9]{64}\.jpg$/.test(asset.display_path) ||
      !/^\/corpus-assets\/[a-z0-9-]+\/[a-f0-9]{64}-preview\.jpg$/.test(asset.preview_path)) return [];
    return [{ id: ref.id, title: asset.title, url: asset.display_path, previewUrl: asset.preview_path,
      sourceUrl: asset.source_url, ...(asset.preview_aspect_ratio ? { aspectRatio: asset.preview_aspect_ratio } : {}), citedRanks: [rank] }];
  });
}
export function mergeImages(images: ImagePreview[]): ImagePreview[] {
  const map = new Map<string, ImagePreview>();
  for (const image of images) {
    const prior = map.get(image.id);
    if (prior) prior.citedRanks = [...new Set([...prior.citedRanks, ...image.citedRanks])].sort((a,b) => a-b);
    else map.set(image.id, { ...image, citedRanks: [...image.citedRanks] });
  }
  return [...map.values()];
}
