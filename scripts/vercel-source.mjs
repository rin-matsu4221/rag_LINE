// Transfer only this project's reviewed runtime source, never an environment file.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, lstatSync, realpathSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import { parseEnv } from "node:util";
const root = realpathSync(process.cwd());
const files = ["package.json", "package-lock.json", "pyproject.toml", "uv.lock", "tsconfig.json", "vercel.json", "Dockerfile.functions", ".dockerignore", ".vercelignore", "apps/web/package.json", "apps/web/tsconfig.json", "apps/web/next.config.ts", "apps/web/next-env.d.ts", "scripts/serverless-worker.ts", "scripts/serve_rag.py", "artifacts/bge-cloudflare-compatibility.json"];
function walk(path) {
  for (const item of readdirSync(path, { withFileTypes: true })) {
    const child = `${path}/${item.name}`;
    if (item.isSymbolicLink()) throw new Error("SOURCE_SYMLINK_REFUSED");
    if (item.isDirectory()) { if (!["node_modules", "__pycache__", ".next"].includes(item.name)) walk(child); }
    else if (/\.(?:ts|tsx|css|json|py)$/.test(child) && !child.endsWith(".test.ts")) files.push(child);
  }
}
for (const dir of ["apps/web/src", "packages/contracts", "services/rag/src", "src"]) walk(dir);
function assets(path) {
  if (!existsSync(path)) return;
  for (const item of readdirSync(path, { withFileTypes: true })) {
    const child = `${path}/${item.name}`;
    if (item.isSymbolicLink()) throw new Error("ASSET_SYMLINK_REFUSED");
    if (item.isDirectory()) assets(child);
    else if (/\/[a-f0-9]{64}(?:-preview)?\.jpg$/.test(child)) files.push(child);
    else throw new Error("UNREVIEWED_ASSET_REFUSED");
  }
}
assets("apps/web/public/corpus-assets");
const names = [...new Set(files)].sort();
function read(file) {
  const path = resolve(root, file), safe = relative(root, realpathSync(path));
  if (safe === ".." || safe.startsWith(`..${sep}`) || lstatSync(path).isSymbolicLink() || /(^|\/)\.env/.test(file)) throw new Error("SOURCE_PATH_REFUSED");
  return readFileSync(path);
}
const [mode, indexText, offsetText, lengthText] = process.argv.slice(2);
if (mode === "manifest") {
  const secrets = [];
  for (const path of [".env", "services/rag/.env"]) {
    const env = parseEnv(readFileSync(path, "utf8"));
    for (const [key, value] of Object.entries(env)) if (/(?:TOKEN|SECRET|API_KEY|DATABASE_URL)$/.test(key) && value.length >= 16) secrets.push(value);
  }
  const manifest = names.map(file => {
    const bytes = read(file);
    if (secrets.some(value => bytes.includes(Buffer.from(value)))) throw new Error("SECRET_IN_SOURCE_REFUSED");
    return { file, size: bytes.length, sha: createHash("sha1").update(bytes).digest("hex") };
  });
  const totalBytes = manifest.reduce((sum, item) => sum + item.size, 0);
  const maxSourceBytes = indexText === "--retain-previous-corpus-assets" ? 85_000_000 : 80_000_000;
  if (totalBytes > maxSourceBytes) throw new Error("PUBLIC_SOURCE_SIZE_LIMIT_EXCEEDED");
  console.log(JSON.stringify({ files: manifest, totalBytes, sourceHash: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"), secretScan: "passed" }));
} else if (mode === "chunk") {
  const index = Number(indexText), offset = Number(offsetText);
  const length = lengthText === undefined ? 12000 : Number(lengthText);
  if (!Number.isInteger(index) || !Number.isInteger(offset) || index < 0 || offset < 0 || !names[index] ||
      !Number.isInteger(length) || length < 3 || length > 60000 || length % 3 !== 0) throw new Error("INVALID_CHUNK");
  const bytes = read(names[index]);
  console.log(JSON.stringify({ file: names[index], offset, data: bytes.subarray(offset, offset + length).toString("base64") }));
} else throw new Error("Usage: vercel-source.mjs manifest|chunk INDEX OFFSET");
