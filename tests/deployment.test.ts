import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseConfig } from "../src/config";

const config = JSON.parse(readFileSync("vercel.json", "utf8"));
test("Neon transport cannot send database credentials to an unrelated WebSocket host", () => {
  assert.throws(() => parseConfig({ NODE_ENV: "test", DATABASE_TRANSPORT: "neon-ws", DATABASE_URL: "postgres://a:b@unrelated.example/db" }), /NEON_TRANSPORT_REQUIRES_NEON_HOST/);
  assert.throws(() => parseConfig({ NODE_ENV: "test", DATABASE_TRANSPORT: "neon-ws", DATABASE_URL: "postgres://a:b@neon.tech.evil.example/db" }), /NEON_TRANSPORT_REQUIRES_NEON_HOST/);
  assert.throws(() => parseConfig({ NODE_ENV: "test", DATABASE_TRANSPORT: "http" }), /INVALID_DATABASE_TRANSPORT/);
  assert.equal(parseConfig({ NODE_ENV: "test", DATABASE_TRANSPORT: "neon-ws", DATABASE_URL: "postgres://a:b@ep-example.neon.tech/db" }).databaseTransport, "neon-ws");
});
test("public routing exposes LINE and LIFF only; admin and Python stay private", () => {
  const routes = config.rewrites.map((r: { source: string }) => r.source);
  for (const route of ["/api/line/webhook", "/api/liff/:path*", "/liff"]) assert.ok(routes.includes(route));
  // Exercise the routing boundary, including trailing slashes and nested paths.
  const exposed = (path: string) => routes.some((source: string) => source.endsWith("/:path*")
    ? path === source.slice(0, -7) || path.startsWith(source.slice(0, -7) + "/") : path === source);
  for (const path of ["/api/admin/status", "/api/admin/status/", "/api/admin/invitations", "/v1/rag", "/health/ready", "/.env", "/services/rag/.env", "/artifacts/bge-cloudflare-compatibility.json"]) assert.equal(exposed(path), false, path);
  for (const path of ["/liff", "/api/line/webhook", "/api/liff/answers/123", "/_next/static/chunk.js"]) assert.equal(exposed(path), true, path);
  assert.equal(config.services.web.framework, "nextjs");
  assert.equal(config.services.web.root, "apps/web");
});
test("on-demand private work uses queues without a daemon or periodic poller", () => {
  assert.equal(config.daemons, undefined);
  assert.deepEqual(config.services.web.bindings, [{ type: "service", service: "work", format: "url", env: "WORKER_INTERNAL_URL" }]);
  for (const stage of ["generation", "delivery", "logs", "maintenance", "probe"]) {
    const fn = config.services.web.functions[`src/app/api/work/${stage}/route.ts`];
    assert.equal(fn.maxDuration, 300);
    assert.deepEqual(fn.experimentalTriggers, [{ type: "queue/v2beta", topic: `rag-line-${stage}-v3`, maxConcurrency: stage === "generation" ? 2 : 1, retryAfterSeconds: 5 }]);
    assert.ok(!config.rewrites.some((r: { source: string }) => r.source.startsWith("/api/work")));
  }
  const work = config.services.work;
  assert.equal(work.runtime, "container");
  const image = readFileSync(resolve(work.root, work.entrypoint), "utf8");
  assert.match(image, /uv sync --locked --extra pinecone --no-dev/);
  assert.match(image, /USER researcher/);
  assert.match(image, /RAG_SERVICE_URL=http:\/\/127\.0\.0\.1:8100/);
  assert.match(image, /serverless-worker\.ts/);
  assert.doesNotMatch(readFileSync("scripts/serverless-worker.ts", "utf8"), /setInterval|listenForWork|runMaintenanceLoop/);
  const ignore = readFileSync(".dockerignore", "utf8");
  assert.match(ignore, /^\*$/m);
  assert.match(ignore, /\*\*\/\.env\*/);
  assert.match(readFileSync(".vercelignore", "utf8"), /\*\*\/\.env\*/);
});
