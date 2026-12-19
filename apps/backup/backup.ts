#!/usr/bin/env -S node --import=tsx
// Back up the Network's Postgres to the private R2 backup bucket.
//   node --import tsx --env-file-if-exists=.env apps/backup/backup.ts                 # BACKUP_DATABASE_URL -> R2 (the Railway cron service)
//   node --import tsx --env-file-if-exists=.env apps/backup/backup.ts --out ./runs/backup --local   # a local copy only, no upload
//
// What it does:
//  1. Opens a read-only REPEATABLE READ transaction on BACKUP_DATABASE_URL and exports its snapshot.
//  2. Counts the rows of every table in that snapshot (manifest.json), then runs pg_dump --snapshot
//     on the same snapshot (db.dump, custom format), so the counts and the dump agree exactly.
//  3. Dumps the roles without passwords (roles.sql; needs a superuser, else it is skipped with a warning).
//  4. Checks that the bucket is not public (an unauthenticated GET of a probe object must be refused),
//     encrypts db.dump and roles.sql (AES-256-GCM, BACKUP_ENCRYPTION_KEY; required unless PLATFORM_ENV=dev),
//     uploads them and manifest.json to BACKUP_R2_BUCKET under a unique backup run prefix and deletes the local copy.
//  5. Calls BACKUP_HEARTBEAT_URL (optional, https) after the upload, so a missed or failed run raises the monitor's alert.
// The dump holds member data (phone numbers, messages). The bucket must be private, its token scoped to
// it alone, and a lifecycle rule deletes objects after 35 days. Logs never hold a URL.
// Without the encryption key nobody can read an uploaded dump: keep a copy of the key outside Railway.
import { devLoopbackUrl, isSimulationLoopbackAllowed, resolvePublicHttpsUrl, type DevLoopbackEnv } from "../../packages/core/src/dev-loopback.ts";
import { fileAt, writePath } from "../../packages/core/src/runtime/files.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { ADDITIONAL_COUNT_SCHEMAS, assertBucketPrivate, backupBucketFromEnv, backupKeyFromEnv, encryptFile, manifestCountSummary, pgBin, redactUrls, rowCounts, run, type BackupKey, type Manifest } from "./lib.ts";

/**
 * Validated public HTTPS heartbeat URL (rejects credentials, loopback, private/metadata IPs;
 * allows HTTPS loopback in PLATFORM_ENV=dev and HTTP loopback strictly when SIMULATION_MODE=1
 * in a non-deployed environment).
 */
export function resolveBackupHeartbeatUrl(raw: string | undefined, env: DevLoopbackEnv = process.env): string | undefined {
  if (env.SIMULATION_MODE?.trim() === "1" && isSimulationLoopbackAllowed(env)) {
    const simLoopback = devLoopbackUrl(raw, env);
    if (simLoopback) return simLoopback;
  }
  const resolved = resolvePublicHttpsUrl(raw, { allowDevLoopback: true, env });
  return resolved?.startsWith("https://") ? resolved : undefined;
}

/** libpq environment for a URL: the password never appears in a process list. */
export function pgEnv(url: string): Record<string, string> {
  const u = new URL(url);
  // A libpq URI query is percent-encoded, not form-encoded: "+" is a literal plus, not a space
  // (URLSearchParams would turn ?password=a+b into "a b" and pg_dump would fail to log in).
  const q = new Map<string, string>();
  for (const part of u.search.slice(1).split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const decode = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };
    const key = decode(eq < 0 ? part : part.slice(0, eq));
    if (!q.has(key)) q.set(key, eq < 0 ? "" : decode(part.slice(eq + 1)));
  }
  const env: Record<string, string> = {
    PGHOST: q.get("host") || u.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: q.get("port") || (u.port || "5432"),
    PGDATABASE: q.get("dbname") || decodeURIComponent(u.pathname.slice(1)),
    PGUSER: q.get("user") || decodeURIComponent(u.username),
  };
  const password = q.get("password") || (u.password ? decodeURIComponent(u.password) : null);
  if (password) env.PGPASSWORD = password;
  const params: Record<string, string> = {
    sslmode: "PGSSLMODE", sslrootcert: "PGSSLROOTCERT", sslcert: "PGSSLCERT",
    sslkey: "PGSSLKEY", sslcrl: "PGSSLCRL", sslsni: "PGSSLSNI",
    connect_timeout: "PGCONNECT_TIMEOUT", options: "PGOPTIONS",
    application_name: "PGAPPNAME", channel_binding: "PGCHANNELBINDING",
    target_session_attrs: "PGTARGETSESSIONATTRS", hostaddr: "PGHOSTADDR",
    sslpassword: "PGSSLPASSWORD", passfile: "PGPASSFILE", service: "PGSERVICE",
  };
  for (const [param, name] of Object.entries(params)) {
    const value = q.get(param);
    if (value) env[name] = value;
  }
  return env;
}

export interface BackupResult { dir: string; manifest: Manifest; bytes: number }

/** Dump one database into `outDir` (db.dump, roles.sql when allowed, manifest.json). */
export async function backup(o: { url: string; outDir: string; roles?: boolean; log?: (msg: string, f?: Record<string, unknown>) => void }): Promise<BackupResult> {
  const log = o.log ?? (() => {});
  await mkdir(o.outDir, { recursive: true, mode: 0o700 });
  const dump = join(o.outDir, "db.dump");
  const env = pgEnv(o.url);
  const sql = new SQL({ url: o.url, max: 1, connection: { application_name: "network-backup" } });
  let manifest!: Manifest;
  try {
    await sql.begin(async tx => {
      await tx`set transaction isolation level repeatable read, read only`;
      const [{ snap }] = await tx`select pg_export_snapshot() as snap` as { snap: string }[];
      const snapshot = tx as unknown as SQL;
      const counts = await rowCounts(snapshot);
      const additionalRowCounts = await rowCounts(snapshot, ADDITIONAL_COUNT_SCHEMAS);
      const [{ server_version }] = await tx`show server_version` as { server_version: string }[];
      const [{ system_id }] = await tx`select system_identifier::text as system_id from pg_control_system()` as { system_id: string }[];
      const version = (await run([pgBin("pg_dump"), "--version"])).trim();
      // The dump reads the exported snapshot while this transaction stays open.
      await run([pgBin("pg_dump"), "--format=custom", "--no-password", `--snapshot=${snap}`, `--file=${dump}`], { env });
      manifest = { version: 1, createdAt: new Date().toISOString(), database: env.PGDATABASE!, serverVersion: server_version, pgDump: version, rowCounts: counts, additionalRowCounts, files: { dump: "db.dump" }, source: { host: env.PGHOST!, port: env.PGPORT!, systemId: system_id } };
    });
  } finally { await sql.close(); }
  if (o.roles !== false) {
    try {
      await run([pgBin("pg_dumpall"), "--roles-only", "--no-role-passwords", "--no-password", `--file=${join(o.outDir, "roles.sql")}`], { env });
      manifest.files.roles = "roles.sql";
    } catch (e) { log("roles not dumped (needs a superuser login); a restore on the same server does not need them", { error: redactUrls((e as Error).message) }); }
  }
  await writePath(join(o.outDir, "manifest.json"), JSON.stringify(manifest, null, 1));
  const bytes = (await stat(dump)).size;
  return { dir: o.outDir, manifest, bytes };
}

/**
 * Upload a backup directory to the bucket under `prefix`. Returns the keys. First the bucket's privacy
 * check (assertBucketPrivate); with a key, db.dump and roles.sql go up encrypted as `<name>.enc` and the
 * manifest says so. `key` undefined uploads plain files (PLATFORM_ENV=dev only: backupKeyFromEnv).
 */
export async function upload(dir: string, manifest: Manifest, prefix: string, env: Record<string, string | undefined> = process.env, key: BackupKey | undefined = backupKeyFromEnv(env), o: { fetch?: typeof fetch } = {}): Promise<string[]> {
  const bucket = backupBucketFromEnv(env);
  await assertBucketPrivate({ prefix, env, ...(o.fetch ? { fetch: o.fetch } : {}) });
  const files = ["db.dump", ...(manifest.files.roles ? ["roles.sql"] : [])];
  const keys: string[] = [];
  const sent: Manifest = key ? { ...manifest, encryption: { alg: "aes-256-gcm", kdf: "hkdf-sha256", keyId: key.id } } : manifest;
  for (const f of files) {
    let local = join(dir, f), name = f;
    if (key) { name = `${f}.enc`; local = join(dir, name); await encryptFile(join(dir, f), local, key); }
    const k = `${prefix}/${name}`;
    await bucket.write(k, await fileAt(local).blob(), { type: "application/octet-stream" });
    keys.push(k);
  }
  // The manifest goes last: a prefix with a manifest is a complete backup.
  await bucket.write(`${prefix}/manifest.json`, JSON.stringify(sent, null, 1), { type: "application/json" });
  keys.push(`${prefix}/manifest.json`);
  return keys;
}

if (import.meta.main) {
  const { parseArgs } = await import("node:util");
  const { values: a } = parseArgs({ options: { out: { type: "string" }, local: { type: "boolean", default: false } } });
  const line = (level: string, msg: string, f: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, svc: "backup", ...f }));
  const url = process.env.BACKUP_DATABASE_URL;
  if (!url) { line("error", "BACKUP_DATABASE_URL is not set"); process.exit(1); }
  // Before the dump: an upload without the encryption key (staging, production) is refused at once.
  let key: BackupKey | undefined;
  if (!a.local) {
    try { key = backupKeyFromEnv(); } catch (e) { line("error", (e as Error).message); process.exit(1); }
    if (!key) line("warn", "PLATFORM_ENV=dev and no BACKUP_ENCRYPTION_KEY: the dump is uploaded unencrypted");
  }
  const startedAt = new Date();
  const utcSecond = startedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const milliseconds = String(startedAt.getUTCMilliseconds()).padStart(3, "0");
  const stamp = `${utcSecond}_${milliseconds}_${randomUUID()}`;
  const dir = a.out ? join(a.out, stamp) : await mkdtemp(join(tmpdir(), "network-backup-"));
  try {
    const t0 = performance.now();
    const r = await backup({ url, outDir: dir, log: (m, f) => line("warn", m, f) });
    line("info", "dump", { bytes: r.bytes, ...manifestCountSummary(r.manifest), server: r.manifest.serverVersion, ms: Math.round(performance.now() - t0) });
    if (!a.local) {
      const prefix = `${(process.env.BACKUP_PREFIX ?? `postgres/${process.env.PLATFORM_ENV ?? "dev"}`).replace(/\/+$/, "")}/${stamp}`;
      const keys = await upload(dir, r.manifest, prefix, process.env, key);
      line("info", "backup uploaded", { prefix, files: keys.length, encrypted: !!key });
      // A dead man's switch for the job: called only after a complete upload. The URL is never logged.
      const hb = process.env.BACKUP_HEARTBEAT_URL?.trim();
      if (hb) {
        const heartbeatUrl = resolveBackupHeartbeatUrl(hb);
        if (!heartbeatUrl) line("warn", "BACKUP_HEARTBEAT_URL must be a public https url: not called");
        else await fetch(heartbeatUrl, { redirect: "error", signal: AbortSignal.timeout(5_000) }).then(r => line(r.ok ? "info" : "warn", "heartbeat", { status: r.status }), e => line("warn", "heartbeat failed", { error: (e as Error).name }));
      }
    } else line("info", "backup kept locally", { dir });
  } catch (e) {
    line("error", "backup failed", { error: redactUrls((e as Error).message) });
    process.exitCode = 1;
  } finally {
    if (!a.local) await rm(dir, { recursive: true, force: true });
  }
}
