// Capacity and provenance gate. Missing account usage always blocks release.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const root="data/corpus/web-20261120-v2";
const corpus=JSON.parse(readFileSync(`${root}/corpus.json`,"utf8"));
const source=spawnSync(process.execPath,["scripts/vercel-source.mjs","manifest"],{encoding:"utf8",windowsHide:true});
if(source.status!==0)throw Error("PUBLIC_SOURCE_CAPACITY_OR_SECRET_SCAN_FAILED");
const manifest=JSON.parse(source.stdout);
writeFileSync(`${root}/upload-manifest.json`,JSON.stringify(manifest,null,2)+"\n");
let usage;
try {usage=JSON.parse(readFileSync(`${root}/vercel-usage.json`,"utf8"));}catch{usage={};}
// A reference scenario, not a claim about actual traffic. Account for separate
// LINE and LIFF fetches: 3 LINE + all 5 cited LIFF figures, including previews.
const assets=Object.values(JSON.parse(readFileSync(`${root}/images.json`,"utf8"))).filter(i=>i.review!=="excluded-decoration");
const maxDisplay=Math.max(...assets.map(i=>i.display_bytes)),maxPreview=Math.max(...assets.map(i=>i.preview_bytes));
const projectedAnswers=usage.estimatedMonthlyImageAnswers ?? 1000;
if(!Number.isInteger(projectedAnswers)||projectedAnswers<1)throw Error("INVALID_MONTHLY_IMAGE_ANSWER_ESTIMATE");
const perAnswerBytes=Math.ceil(8*(maxDisplay+maxPreview)*1.05),perAnswerRequests=16;
const projectedBytes=projectedAnswers*perAnswerBytes,projectedRequests=projectedAnswers*perAnswerRequests;
const blockers=[];
if(!usage.period || !Number.isFinite(usage.edgeRequests) || usage.edgeRequests<0)blockers.push("EDGE_REQUESTS_AND_PERIOD_NOT_CONFIRMED");
if(!Number.isFinite(usage.fastDataTransferBytes)||usage.fastDataTransferBytes<0)blockers.push("FAST_DATA_TRANSFER_NOT_CONFIRMED");
if(usage.fastDataTransferBytes+projectedBytes>100_000_000_000)blockers.push("FAST_DATA_TRANSFER_BUDGET_EXCEEDED");
if(usage.edgeRequests+projectedRequests>1_000_000)blockers.push("EDGE_REQUEST_BUDGET_EXCEEDED");
if(manifest.totalBytes>80_000_000)blockers.push("PUBLIC_SOURCE_OVER_80MB");
const verification=JSON.parse(readFileSync(`${root}/vector-verification.json`,"utf8"));
if(!verification.all_verified||verification.models.length!==4)blockers.push("FOUR_MODEL_VERIFICATION_MISSING");
if(verification.corpus_sha256!==corpus.sha256)blockers.push("CORPUS_VERIFICATION_VERSION_MISMATCH");
const security=JSON.parse(readFileSync("artifacts/web-corpus-security-audit-after.json","utf8"));
if(security.metadata?.vulnerabilities?.total!==0)blockers.push("SECURITY_AUDIT_NOT_CLEAR");
const report={checkedAt:new Date().toISOString(),corpusVersion:corpus.version,corpusSha256:corpus.sha256,
  sourceHash:manifest.sourceHash,sourceBytes:manifest.totalBytes,displayAndPreviewBytes:corpus.display_total_bytes,
  originalImageBytes:corpus.original_bytes,displayImages:corpus.images,maxDisplayBytes:maxDisplay,maxPreviewBytes:maxPreview,
  originalImagesExcluded:true,workerImagesExcluded:true,secretScan:manifest.secretScan,
  usage,estimate:{monthlyImageAnswers:projectedAnswers,bytes:projectedBytes,requests:projectedRequests,
  scenarios:[1000,5000,10000].map(answers=>({answers,bytes:answers*perAnswerBytes,requests:answers*perAnswerRequests})),
  method:"3 LINE + 5 LIFF figures fetched independently, full size and preview at maximum bytes, plus 5% overhead; CDN cache does not cancel transfer"},
  limits:{sourceTargetBytes:80_000_000,cliUploadBytes:100_000_000,monthlyTransferBytes:100_000_000_000,monthlyRequests:1_000_000},
  blockers,capacityGatePassed:blockers.length===0};
writeFileSync(`${root}/release-gate.json`,JSON.stringify(report,null,2)+"\n");
console.log(JSON.stringify(report,null,2));
if(blockers.length)process.exitCode=2;
