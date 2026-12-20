import { join } from "node:path";
import { serveHttp } from "../../packages/core/src/runtime/http.ts";
import { spawnProcess } from "../../packages/core/src/runtime/process.ts";

export async function fakeBucket(bucket: string, refusePut?: (key: string) => boolean) {
  const objects = new Map<string, Uint8Array>();
  const state = { public: false, unsignedStatus: 403, unsignedBody: "Unsigned request refused" };
  const signed = (req: Request) => !!req.headers.get("authorization") || new URL(req.url).searchParams.has("X-Amz-Signature");
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const server = await serveHttp({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const path = decodeURIComponent(u.pathname.slice(1)).replace(/\/$/, "");
      const readingObject = path.startsWith(`${bucket}/`) && (req.method === "GET" || req.method === "HEAD");
      if (!signed(req) && !(state.public && readingObject)) {
        return new Response(state.unsignedBody, { status: state.unsignedStatus });
      }
      if (path === bucket && req.method === "GET") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const after = u.searchParams.get("start-after") ?? "";
        const keys = [...objects.keys()].filter(k => k.startsWith(prefix) && k > after).sort();
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${
          keys.map(k => `<Contents><Key>${esc(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("")}</ListBucketResult>`;
        return new Response(xml, { headers: { "content-type": "application/xml" } });
      }
      if (!path.startsWith(`${bucket}/`)) return new Response("NoSuchBucket", { status: 404 });
      const key = path.slice(bucket.length + 1);
      if (req.method === "PUT") {
        if (refusePut?.(key)) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403, headers: { "content-type": "application/xml" } });
        objects.set(key, new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { status: 200, headers: { etag: '"x"' } });
      }
      if (req.method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
      const o = objects.get(key);
      if (!o) return new Response("NoSuchKey", { status: 404 });
      return new Response(req.method === "HEAD" ? null : Buffer.from(o), { status: 200, headers: { "content-length": String(o.length), etag: '"x"' } });
    },
  });
  const env = { BACKUP_R2_ENDPOINT: `http://127.0.0.1:${server.port}`, BACKUP_R2_BUCKET: bucket, BACKUP_R2_ACCESS_KEY_ID: "test", BACKUP_R2_SECRET_ACCESS_KEY: "test-secret" };
  return { objects, state, env, stop: () => server.stop(true) };
}

export async function backupCli(command: "backup" | "restore", args: string[], env: Record<string, string>, { startedAt }: { startedAt?: number } = {}) {
  const script = join(import.meta.dirname, `${command}.ts`);
  const clock = startedAt === undefined ? [] : ["--import", `data:text/javascript,${encodeURIComponent(
    `import { mock } from "node:test"; mock.timers.enable({ apis: ["Date"], now: ${startedAt} });`,
  )}`];
  const child = spawnProcess([process.execPath, ...clock, "--import", "tsx", script, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "", PG_BIN_DIR: process.env.PG_BIN_DIR ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  const lines = stdout.split("\n").filter(line => line.startsWith("{")).map((line): Record<string, unknown> => {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected a CLI log record");
    return Object.fromEntries(Object.entries(value));
  });
  return { code, lines, logs: stdout + stderr };
}
