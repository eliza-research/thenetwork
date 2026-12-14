// Shared parts of the backup and restore scripts (docs/deploy.md section 8, runbook-real.md section 8).
// A backup is three files under one prefix: db.dump (pg_dump custom format), roles.sql (pg_dumpall
// --roles-only --no-role-passwords) and manifest.json (exact row counts per table, taken in the same
// snapshot as the dump, so a restore can be checked table by table).
// Before upload, db.dump and roles.sql are encrypted (AES-256-GCM, BACKUP_ENCRYPTION_KEY) into
// db.dump.enc and roles.sql.enc; the manifest holds counts and names only and stays plain.
import { findExecutable, spawnProcess } from "../../packages/core/src/runtime/process.ts";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ObjectStore } from "../../packages/core/src/runtime/object-store.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";

export const SCHEMAS = ["network", "platform", "notify", "oauth", "public"];
export const ADDITIONAL_COUNT_SCHEMAS = ["analytics", "marketing"];

export interface Manifest {
  version: 1;
  createdAt: string;
  database: string;
  /** server_version of the source (restore with a client of the same major version or newer). */
  serverVersion: string;
  pgDump: string;
  rowCounts: Record<string, number>;
  additionalRowCounts?: Record<string, number>;
  files: { dump: string; roles?: string };
  /**
   * The source server (host and port, never a login): a restore refuses this database on this server and never runs roles.sql here.
   * `systemId` (pg_control_system) names the cluster whatever host name reaches it.
   */
  source?: { host: string; port: string; systemId?: string };
  /** Set when the uploaded files are encrypted: each file is stored as `<name>.enc`. */
  encryption?: { alg: "aes-256-gcm"; kdf: "hkdf-sha256"; keyId: string };
}

/** A Postgres client program: PG_BIN_DIR, then Homebrew's postgresql@16..18, then PATH. */
export function pgBin(name: "pg_dump" | "pg_dumpall" | "pg_restore" | "psql"): string {
  const dirs = [process.env.PG_BIN_DIR, "/opt/homebrew/opt/postgresql@16/bin", "/opt/homebrew/opt/postgresql@17/bin", "/opt/homebrew/opt/postgresql@18/bin"].filter(Boolean) as string[];
  for (const d of dirs) if (existsSync(`${d}/${name}`)) return `${d}/${name}`;
  const w = findExecutable(name);
  if (!w) throw new Error(`${name} not found: install the Postgres client (deploy/backup/Dockerfile has it), or set PG_BIN_DIR`);
  return w;
}

/** Run a program; throw with its last stderr lines when it fails. Connection URLs go in the environment or as arguments, never in a log line. */
export async function run(cmd: string[], o: { env?: Record<string, string>; stdin?: Blob } = {}): Promise<string> {
  const p = spawnProcess(cmd, { stdout: "pipe", stderr: "pipe", stdin: o.stdin ?? "ignore", env: { ...process.env, ...o.env } as Record<string, string> });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]!.split("/").pop()} exited ${code}: ${redactUrls(err).trim().split("\n").slice(-3).join(" | ")}`);
  return out;
}

/**
 * Hide passwords in any postgres:// URL: the userinfo password and the `password`/`sslpassword`
 * query parameters pgEnv accepts. The scheme is case-insensitive, the user may be empty, and a
 * password may itself contain "@" (the last "@" in the authority ends the userinfo).
 */
export const redactUrls = (s: string) =>
  s.replace(/\bpostgres(?:ql)?:\/\/[^\s"'<>]+/gi, (url) => {
    const schemeEnd = url.indexOf("://") + 3;
    const rest = url.slice(schemeEnd);
    const authorityEnd = rest.search(/[/?#]/);
    const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
    const tail = authorityEnd === -1 ? "" : rest.slice(authorityEnd);
    const at = authority.lastIndexOf("@");
    const userinfo = at === -1 ? "" : authority.slice(0, at);
    const colon = userinfo.indexOf(":");
    const safeAuthority = colon === -1 ? authority : `${userinfo.slice(0, colon)}:***${authority.slice(at)}`;
    const safeTail = tail.replace(/([?&](?:password|sslpassword)=)[^&#]*/gi, (m, prefix: string) => (m.length > prefix.length ? `${prefix}***` : m));
    return `${url.slice(0, schemeEnd)}${safeAuthority}${safeTail}`;
  });

/** Exact row counts in the selected schemas (as `schema.table`), inside the given transaction or connection. */
export async function rowCounts(q: SQL, schemas = SCHEMAS): Promise<Record<string, number>> {
  const tables = await q`select schemaname as s, tablename as t from pg_tables where schemaname in ${q(schemas)} order by 1, 2` as { s: string; t: string }[];
  const out: Record<string, number> = {};
  for (const { s, t } of tables) {
    const [r] = await q.unsafe(`select count(*)::int as n from "${s.replace(/"/g, '""')}"."${t.replace(/"/g, '""')}"`);
    out[`${s}.${t}`] = Number(r?.n ?? 0);
  }
  return out;
}

export function manifestCountSummary(manifest: Manifest): { tables: number; rows: number } {
  const counts = [...Object.values(manifest.rowCounts), ...Object.values(manifest.additionalRowCounts ?? {})];
  return { tables: counts.length, rows: counts.reduce((total, count) => total + count, 0) };
}

/** The tables whose counts differ (or that one side lacks). Empty: the restore matches the manifest. */
export function compareCounts(want: Record<string, number>, got: Record<string, number>): { table: string; want: number | null; got: number | null }[] {
  const out: { table: string; want: number | null; got: number | null }[] = [];
  for (const k of [...new Set([...Object.keys(want), ...Object.keys(got)])].sort()) {
    if (want[k] !== got[k]) out.push({ table: k, want: want[k] ?? null, got: got[k] ?? null });
  }
  return out;
}

/**
 * The private backup bucket: BACKUP_R2_BUCKET, BACKUP_R2_ENDPOINT (or BACKUP_R2_ACCOUNT_ID),
 * BACKUP_R2_ACCESS_KEY_ID, BACKUP_R2_SECRET_ACCESS_KEY. A token for this bucket only (Object Read and
 * Write), never the photo bucket's.
 */
export function backupBucketFromEnv(env: Record<string, string | undefined> = process.env): ObjectStore {
  const endpoint = env.BACKUP_R2_ENDPOINT ?? (env.BACKUP_R2_ACCOUNT_ID ? `https://${env.BACKUP_R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : undefined);
  const { BACKUP_R2_BUCKET: bucket, BACKUP_R2_ACCESS_KEY_ID: accessKeyId, BACKUP_R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error("the backup bucket needs BACKUP_R2_ENDPOINT (or BACKUP_R2_ACCOUNT_ID), BACKUP_R2_BUCKET, BACKUP_R2_ACCESS_KEY_ID and BACKUP_R2_SECRET_ACCESS_KEY");
  if (env.R2_BUCKET && env.R2_BUCKET === bucket) throw new Error("BACKUP_R2_BUCKET must not be the photo bucket (R2_BUCKET)");
  return new ObjectStore({ endpoint, bucket, accessKeyId, secretAccessKey, region: "auto" });
}

/** A database name a restore may create: lower case, letters, digits and underscores, at most 63 characters. */
export const safeDbName = (n: string) => /^[a-z_][a-z0-9_]{0,62}$/.test(n);

/** The same server, another database. */
export function withDatabase(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

// ------------------------------------------------------------------ encryption (docs/deploy.md 8.1)

/** The first bytes of an encrypted file; then a 12-byte IV, the ciphertext and a 16-byte GCM tag. */
const MAGIC = Buffer.from("NTBKENC1");
const IV_BYTES = 12, TAG_BYTES = 16;
export const MIN_KEY_BYTES = 32;

export interface BackupKey { key: Buffer; id: string }

/**
 * BACKUP_ENCRYPTION_KEY (at least 32 bytes; a human sets it, and keeps a copy outside Railway). The
 * AES key is derived with HKDF-SHA256; `id` (a hash, never the key) names it in the manifest.
 */
export function backupKey(secret: string): BackupKey {
  if (Buffer.byteLength(secret, "utf8") < MIN_KEY_BYTES) throw new Error(`BACKUP_ENCRYPTION_KEY must be at least ${MIN_KEY_BYTES} bytes`);
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), Buffer.from("thenetwork-backup-v1"), 32));
  return { key, id: createHash("sha256").update(key).digest("hex").slice(0, 16) };
}

/**
 * The key a run must use, from the environment. Staging and production (and an unset PLATFORM_ENV)
 * refuse to upload without one; only PLATFORM_ENV=dev may upload a plain dump.
 */
export function backupKeyFromEnv(env: Record<string, string | undefined> = process.env): BackupKey | undefined {
  const secret = env.BACKUP_ENCRYPTION_KEY;
  if (secret) return backupKey(secret);
  if (env.PLATFORM_ENV === "dev") return undefined;
  throw new Error(`BACKUP_ENCRYPTION_KEY is not set: a backup for PLATFORM_ENV=${env.PLATFORM_ENV ?? "(unset)"} is never uploaded unencrypted`);
}

/** Encrypt the file `src` into `dst` (streamed: a dump can be larger than memory). */
export async function encryptFile(src: string, dst: string, k: BackupKey): Promise<void> {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", k.key, iv);
  const out = createWriteStream(dst, { mode: 0o600 });
  out.write(Buffer.concat([MAGIC, iv]));
  // The tag is known only after the last block: append it when the cipher ends.
  const withTag = new Transform({
    transform(chunk, _enc, cb) { cb(null, chunk); },
    flush(cb) { try { cb(null, cipher.getAuthTag()); } catch (e) { cb(e as Error); } },
  });
  await pipeline(createReadStream(src), cipher, withTag, out);
}

/** Decrypt `src` (made by encryptFile) into `dst`. A wrong key or a changed byte fails, and `dst` is removed. */
export async function decryptFile(src: string, dst: string, k: BackupKey): Promise<void> {
  const size = (await stat(src)).size;
  if (size < MAGIC.length + IV_BYTES + TAG_BYTES) throw new Error("not an encrypted backup file (too short)");
  const fh = await open(src, "r");
  const head = Buffer.alloc(MAGIC.length + IV_BYTES), tag = Buffer.alloc(TAG_BYTES);
  try {
    await fh.read(head, 0, head.length, 0);
    await fh.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally { await fh.close(); }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an encrypted backup file (bad header)");
  const decipher = createDecipheriv("aes-256-gcm", k.key, head.subarray(MAGIC.length));
  decipher.setAuthTag(tag);
  const end = size - TAG_BYTES - 1;
  try {
    // An empty plaintext has no ciphertext bytes: the range is empty.
    const input = end >= head.length ? createReadStream(src, { start: head.length, end }) : Readable.from([]);
    await pipeline(input, decipher, createWriteStream(dst, { mode: 0o600 }));
  } catch (e) {
    await rm(dst, { force: true });
    throw new Error(`could not decrypt the backup (wrong BACKUP_ENCRYPTION_KEY, or the file changed): ${(e as Error).message}`);
  }
}

// ------------------------------------------------------------------ bucket privacy (docs/deploy.md 8.1)

/**
 * Check that the bucket is not public before anything is uploaded: write a probe object, then GET it
 * without credentials at the S3 endpoint (path style) and at each URL in BACKUP_PUBLIC_PROBE_URLS
 * (comma-separated bases, for example the bucket's r2.dev URL if one was ever turned on). Any 2xx or
 * 3xx answer is a public bucket. Only 401, 403, or 404 — or Cloudflare R2's unauthenticated S3
 * endpoint 400 (`<Code>InvalidArgument</Code>` + `<Message>Authorization</Message>`) — confirms that
 * the object is not available anonymously. Other errors or no response are inconclusive: also refused.
 * The probe object is deleted afterwards.
 */
function isR2UnauthenticatedS3Error(status: number, body: string): boolean {
  if (status !== 400) return false;
  const snippet = body.slice(0, 4096);
  return (
    snippet.includes("<Error>") &&
    snippet.includes("</Error>") &&
    snippet.includes("<Code>InvalidArgument</Code>") &&
    snippet.includes("<Message>Authorization</Message>")
  );
}

export async function assertBucketPrivate(o: { prefix: string; env?: Record<string, string | undefined>; fetch?: typeof fetch }): Promise<void> {
  const env = o.env ?? process.env;
  const f = o.fetch ?? fetch;
  const bucket = backupBucketFromEnv(env);
  const endpoint = (env.BACKUP_R2_ENDPOINT ?? `https://${env.BACKUP_R2_ACCOUNT_ID}.r2.cloudflarestorage.com`).replace(/\/+$/, "");
  const key = `${o.prefix.replace(/\/+$/, "")}/privacy-probe-${randomBytes(6).toString("hex")}.txt`;
  await bucket.write(key, "privacy probe: this object must not be readable without credentials", { type: "text/plain" });
  try {
    const probes: Array<{ url: string; s3Endpoint: boolean }> = [
      { url: `${endpoint}/${env.BACKUP_R2_BUCKET}/${key}`, s3Endpoint: true },
      ...(env.BACKUP_PUBLIC_PROBE_URLS ?? "")
        .split(",")
        .map(x => x.trim().replace(/\/+$/, ""))
        .filter(Boolean)
        .map(b => ({ url: `${b}/${key}`, s3Endpoint: false })),
    ];
    for (const { url, s3Endpoint } of probes) {
      let status: number;
      let body = "";
      try {
        const r = await f(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
        status = r.status;
        body = status === 400 && s3Endpoint ? await r.text().catch(() => "") : (await r.arrayBuffer().catch(() => undefined), "");
      } catch (e) {
        throw new Error(`bucket privacy check failed: an unauthenticated GET of the probe did not answer (${(e as Error).name}); nothing was uploaded`);
      }
      if (status < 400) throw new Error(`the backup bucket is readable without credentials (HTTP ${status} for the probe object): nothing was uploaded`);
      if (![401, 403, 404].includes(status) && !(s3Endpoint && isR2UnauthenticatedS3Error(status, body))) {
        throw new Error(`bucket privacy check inconclusive (HTTP ${status} for the probe object): nothing was uploaded`);
      }
    }
  } finally {
    await bucket.delete(key).catch(() => undefined);
  }
}

/** A host as a restore compares it: lower case, no root dot, loopback names and addresses as one. */
export function sameServer(a: { host: string; port: string }, b: { host: string; port: string }): boolean {
  const norm = (h: string) => {
    const x = h.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (x === "localhost") return x;
    const v4 = (s: string) => {
      const o = s.split(".");
      return o.length === 4 && o.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255) ? o.map(p => Number(p)) : null;
    };
    const dotted = v4(x);
    if (dotted) return dotted[0] === 127 ? "localhost" : dotted.join(".");
    if (!x.includes(":")) return x;
    const halves = x.split("::");
    if (halves.length > 2) return x;
    const groups = (s: string) => s === "" ? [] : s.split(":").flatMap(g => {
      const tail = v4(g);
      return tail ? [(tail[0] << 8) | tail[1], (tail[2] << 8) | tail[3]] : [/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN];
    });
    const head = groups(halves[0]), tail = halves.length === 2 ? groups(halves[1]) : [];
    if (halves.length === 2 && head.length + tail.length > 7) return x;
    const all = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail] : head;
    if (all.length !== 8 || all.some(g => Number.isNaN(g))) return x;
    if (all.slice(0, 7).every(g => g === 0) && all[7] === 1) return "localhost";
    if (all.slice(0, 5).every(g => g === 0) && all[5] === 0xffff) {
      const mapped = [all[6] >> 8, all[6] & 0xff, all[7] >> 8, all[7] & 0xff];
      return mapped[0] === 127 ? "localhost" : mapped.join(".");
    }
    return all.map(g => g.toString(16)).join(":");
  };
  const port = (p: string) => { const n = Number(p); return p.trim() && Number.isInteger(n) ? String(n) : p.trim() || "5432"; };
  return norm(a.host) === norm(b.host) && port(a.port) === port(b.port);
}
