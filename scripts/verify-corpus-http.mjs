import { readFileSync,writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const root="data/corpus/web-20261120-v2";
const manifest=JSON.parse(readFileSync(`${root}/media-manifest.json`,"utf8"));
const originals=JSON.parse(readFileSync(`${root}/images.json`,"utf8"));
const assets=Object.values(manifest.images).flatMap(image=>{
  const row=originals.find(r=>r.id===image.id);
  return [{path:image.display_path,size:row.display_bytes},{path:image.preview_path,size:row.preview_bytes}];
});
const base=process.argv[2]||"http://127.0.0.1:3200";
if(base!=="http://127.0.0.1:3200" && base!=="https://rag-line-rin-2026.vercel.app")throw Error("UNEXPECTED_HTTP_VERIFICATION_TARGET");
const results=[];
for(let start=0;start<assets.length;start+=8) {
  const batch=await Promise.all(assets.slice(start,start+8).map(async asset=>{
    const response=await fetch(base+asset.path,{method:"HEAD",redirect:"error",signal:AbortSignal.timeout(10000)});
    const type=response.headers.get("content-type"),cache=response.headers.get("cache-control");
    if(response.status!==200||!type?.includes("image/jpeg")||!cache?.includes("immutable")||cache.includes("no-store")||Number(response.headers.get("content-length"))!==asset.size)throw Error("CORPUS_HTTP_HEADER_OR_SIZE_MISMATCH");
    return {path:asset.path,status:response.status,type,cache,size:asset.size};
  }));
  results.push(...batch);
}
const sample=Object.values(manifest.images).find(i=>i.id==="fig-af2c756e126ea6c27fd61de8");
const response=await fetch(base+sample.display_path,{signal:AbortSignal.timeout(10000)});
const digest=createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex");
if(digest!==sample.display_sha256)throw Error("SERVED_IMAGE_HASH_MISMATCH");
const report={checkedAt:new Date().toISOString(),base,passed:true,assets:results,fullImageHashVerified:true,
  scope:base.startsWith("http://127.")?"local-production-build":"public-deployment"};
writeFileSync(`${root}/${base.startsWith("http://127.")?"http-local-verification":"http-public-verification"}.json`,JSON.stringify(report,null,2)+"\n");
console.log(JSON.stringify({passed:true,assets:results.length,fullImageHashVerified:true,scope:report.scope}));
