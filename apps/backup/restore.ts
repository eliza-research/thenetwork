#!/usr/bin/env -S node --import=tsx
import { fileAt, writePath } from "../../packages/core/src/runtime/files.ts";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { initial, managedForkMatchesManifest, shouldApplyRoles, step } from "../../packages/core/src/generated/databaseRestore.ts";
import { pgEnv } from "./backup.ts";
import { checkReplaySource, replayPrivacy, settleRestoredWorkWithoutSource, type PrivacyReplayResult, type RestoredTextsResult } from "./privacy-replay.ts";
import { ADDITIONAL_COUNT_SCHEMAS, backupBucketFromEnv, backupKey, compareCounts, decryptFile, manifestCountSummary, pgBin, redactUrls, rowCounts, run, safeDbName, sameServer, withDatabase, type BackupKey, type Manifest } from "./lib.ts";

const MARKETING_CORE_TABLES = ["campaigns", "humans", "contact_suppression"] as const;

export interface MarketingSchemaCheck {
  present: boolean;
  ok: boolean;
  tables: Record<string, number>;
  missingTables: string[];
}

interface RestoreResult {
  db: string;
  url: string;
  manifest: Manifest;
  mismatches: ReturnType<typeof compareCounts>;
  marketingCheck?: MarketingSchemaCheck;
  privacy?: PrivacyReplayResult;
  texts?: RestoredTextsResult;
  ms: number;
}

async function checkRestoredMarketingSchema(sql: SQL): Promise<MarketingSchemaCheck | undefined> {
  const [schemaRow] = await sql`select 1 as x from information_schema.schemata where schema_name = 'marketing'`;
  if (!schemaRow) return undefined;
  const existingRows = await sql`select tablename from pg_tables where schemaname = 'marketing'` as { tablename: string }[];
  const existing = new Set(existingRows.map((r) => r.tablename));
  const tables: Record<string, number> = {};
  const missingTables: string[] = [];
  for (const tbl of MARKETING_CORE_TABLES) {
    if (!existing.has(tbl)) {
      missingTables.push(tbl);
      continue;
    }
    const [row] = await sql.unsafe(`select count(*)::int as n from marketing."${tbl}"`) as { n: number }[];
    tables[tbl] = Number(row?.n ?? 0);
  }
  return {
    present: true,
    ok: missingTables.length === 0,
    tables,
    missingTables,
  };
}

const MANAGED_PITR_INVOCATION = "Use --managed-pitr with --from, --keep-privileges and --replay. Leave out --r2 and --roles.";

function validateManifestFiles(manifest: Manifest): string[] {
  const dump = manifest.files?.dump;
  const roles = manifest.files?.roles;
  if (dump !== "db.dump") {
    throw new Error(`refusing unexpected manifest dump filename: ${String(dump)}`);
  }
  if (roles !== undefined && roles !== "roles.sql") {
    throw new Error(`refusing unexpected manifest roles filename: ${String(roles)}`);
  }
  return roles ? [dump, roles] : [dump];
}

function managedPitrUrl(raw: string): string {
  const url = URL.parse(raw);
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || /[,%]/.test(url.hostname) ||
      url.pathname.length <= 1 || url.searchParams.has("host") || url.searchParams.has("port")) {
    throw new Error("managed point-in-time recovery requires one host, port and database per URL without endpoint overrides");
  }
  if (!url.port) url.port = "5432";
  return url.href;
}

function assertRestoreEndpointVisible(raw: string): void {
  const url = URL.parse(raw);
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || /[,%]/.test(url.hostname)) {
    throw new Error("refusing restore: RESTORE_DATABASE_URL must name one host, port and database in the url itself, without a multi-host list; put the one real host in RESTORE_DATABASE_URL");
  }
  const allowed = new Set(["sslmode", "sslrootcert", "sslcert", "sslkey"]);
  const params = [...url.searchParams.keys()];
  const bad = params.find(param => !allowed.has(param)) ?? params.find((param, i) => params.indexOf(param) !== i);
  if (bad !== undefined) {
    throw new Error(`refusing restore: the target url carries a ${bad} parameter; sslmode, sslrootcert, sslcert and sslkey, each at most once, are the only query parameters a restore accepts, so psql and pg_restore cannot be sent to a server, database or role the source check never saw; put the real host, port, database and user in RESTORE_DATABASE_URL`);
  }
}

export async function restore(o: { serverUrl: string; db: string; dir: string; keepPrivileges?: boolean; roles?: boolean; replayFrom?: string; sourceLost?: boolean; managedPitr?: boolean; log?: (msg: string, f?: Record<string, unknown>) => void }): Promise<RestoreResult> {
  const t0 = performance.now();
  if (o.managedPitr && (!o.keepPrivileges || !o.replayFrom || o.sourceLost || o.roles)) throw new Error(MANAGED_PITR_INVOCATION);
  const inherited = ["PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGPASSWORD", "PGOPTIONS", "PGSSLMODE", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY", "PGSSLCRL", "PGSSLSNI", "PGSSLPASSWORD", "PGCHANNELBINDING", "PGTARGETSESSIONATTRS", "PGCONNECT_TIMEOUT", "PGAPPNAME"]
    .filter(name => process.env[name]);
  if (inherited.length) {
    throw new Error(o.managedPitr
      ? `clear ${inherited.join(", ")} before running managed point-in-time recovery`
      : `clear ${inherited.join(", ")} before running a restore: inherited libpq environment can send psql and pg_restore to a server, database or role the source check never saw, or weaken its TLS`);
  }
  assertRestoreEndpointVisible(o.serverUrl);
  if (o.replayFrom) assertRestoreEndpointVisible(o.replayFrom);
  const serverUrl = o.managedPitr ? managedPitrUrl(o.serverUrl) : o.serverUrl;
  const replayFrom = o.managedPitr ? managedPitrUrl(o.replayFrom!) : o.replayFrom;
  // spec/databaseRestore.md, "The target must be a valid scratch database name"
  let state = step(initial, { type: "checkName", name: o.db, validName: safeDbName(o.db) });
  if (state.phase !== "ReadingManifest") throw new Error(`refusing to restore into "${o.db}": use a new scratch name such as restore_drill_<date>`);
  const manifest = JSON.parse(await fileAt(join(o.dir, "manifest.json")).text()) as Manifest;
  state = step(state, { type: "checkVersion", versionOne: manifest.version === 1 });
  if (state.phase !== "CheckingSource") throw new Error(`unknown manifest version ${manifest.version}`);
  validateManifestFiles(manifest);
  const target = pgEnv(withDatabase(serverUrl, o.db));
  const targetEndpoint = { host: target.PGHOST!, port: target.PGPORT! };
  const managedFork = o.managedPitr ? targetEndpoint : undefined;
  const expectsProspectStorage = ["platform.external_prospects", "platform.external_prospect_suppressions"]
    .some(table => Object.hasOwn(manifest.rowCounts, table));
  const admin = new SQL({ url: serverUrl, max: 1 });
  try {
    const [{ id }] = await admin`select system_identifier::text as id from pg_control_system()` as { id: string }[];
    const archiveMatchesEndpoint = Boolean(manifest.source && sameServer(manifest.source, targetEndpoint));
    if (managedFork && !managedForkMatchesManifest(archiveMatchesEndpoint, manifest.source?.systemId === undefined || manifest.source.systemId === id)) {
      throw new Error("the backup manifest does not match the recovered service: verify the dump source and RESTORE_DATABASE_URL bindings");
    }
    // spec/databaseRestore.md, "Manifest admission refuses source writes and unavailable dump files"
    state = step(state, { type: "checkManifest", manifest: {
      sourceKnown: Boolean(manifest.source),
      sameServer: archiveMatchesEndpoint || Boolean(manifest.source && manifest.source.systemId === id),
      ownDatabase: o.db === manifest.database, rolesRequested: Boolean(o.roles), keepPrivileges: Boolean(o.keepPrivileges),
      encrypted: Boolean(manifest.encryption), dumpPresent: Boolean(manifest.encryption && manifest.files?.dump && existsSync(join(o.dir, manifest.files.dump))),
      replaySource: Boolean(replayFrom), sourceLost: Boolean(o.sourceLost),
    } });
    switch (state.reason) {
      case "OwnDatabase": throw new Error(`refusing to restore into the backup's own database "${o.db}" on its own server`);
      case "RolesOnSource": throw new Error("refusing --roles: roles.sql changes roles for the whole server, and this is the source server (or the backup does not name its source)");
      case "NeedsDecryption": throw new Error("the backup is encrypted: download it with restore.ts --r2 (BACKUP_ENCRYPTION_KEY), which decrypts it");
      case "NeedsReplaySource": throw new Error("a recovery needs --replay (RESTORE_SOURCE_DATABASE_URL) or --source-lost: erasures, STOPs, leaves and bans after the backup must not be lost silently");
    }
    const [exists] = await admin`select 1 as x from pg_database where datname = ${o.db}`;
    state = step(state, { type: "checkTarget", targetExists: Boolean(exists) });
    if (state.phase !== "CreatingTarget") throw new Error(`database ${o.db} already exists: a restore only creates a new one`);
    if (replayFrom) {
      const fork = managedFork ? { endpoint: managedFork, admin } : undefined;
      await checkReplaySource(replayFrom, fork, expectsProspectStorage);
    }
    await admin.unsafe(`create database "${o.db}"`);
    state = step(state, { type: "recordCreation" });
  } finally { await admin.close(); }
  const url = withDatabase(serverUrl, o.db);
  const env = pgEnv(url);
  try {
    const rolesFile = manifest.files.roles && join(o.dir, manifest.files.roles);
    if (rolesFile && shouldApplyRoles(state, existsSync(rolesFile))) {
      await run([pgBin("psql"), "--no-password", "--quiet", "-v", "ON_ERROR_STOP=0", "-f", rolesFile], { env: { ...env, PGOPTIONS: "-c client_min_messages=error" } }).catch(e => o.log?.("roles: some statements failed", { error: redactUrls((e as Error).message) }));
    }
    const privileges = state.keepPrivileges ? [] : ["--no-owner", "--no-privileges"];
    await run([pgBin("pg_restore"), "--no-password", "--exit-on-error", ...privileges, `--dbname=${env.PGDATABASE}`, join(o.dir, manifest.files.dump)], { env });
    state = step(state, { type: "recordDump" });
    const sql = new SQL({ url, max: 1 });
    let mismatches: RestoreResult["mismatches"];
    let marketingCheck: MarketingSchemaCheck | undefined;
    try {
      mismatches = compareCounts(manifest.rowCounts, await rowCounts(sql));
      if (manifest.additionalRowCounts !== undefined) {
        mismatches.push(...compareCounts(manifest.additionalRowCounts, await rowCounts(sql, ADDITIONAL_COUNT_SCHEMAS)));
      }
      marketingCheck = await checkRestoredMarketingSchema(sql);
      if (marketingCheck && !marketingCheck.ok) {
        throw new Error(`restored marketing schema is missing core tables: ${marketingCheck.missingTables.join(", ")}`);
      }
    } finally { await sql.close(); }
    state = step(state, { type: "recordCounts", countsAgree: mismatches.length === 0 });
    let privacy: PrivacyReplayResult | undefined;
    if (state.phase === "ReplayingPrivacy") {
      privacy = await replayPrivacy({ sourceUrl: replayFrom!, targetUrl: url, queuedAt: new Date(), managedFork, expectsProspectStorage });
      state = step(state, { type: "recordPrivacyReplay" });
    }
    if (state.phase !== "Finished") throw new Error("restore did not complete the row-count check and the privacy replay");
    const texts = o.sourceLost && !state.replayPrivacy ? await settleRestoredWorkWithoutSource({ targetUrl: url, at: new Date() }) : undefined;
    return { db: o.db, url, manifest, mismatches, ...(marketingCheck ? { marketingCheck } : {}), ...(privacy ? { privacy } : {}), ...(texts ? { texts } : {}), ms: Math.round(performance.now() - t0) };
  } catch (e) {
    // A failed restore drops the scratch database it made: it can hold part of the member data (SD-363).
    const drop = new SQL({ url: serverUrl, max: 1 });
    try { await drop.unsafe(`drop database if exists "${o.db}" with (force)`); }
    catch (d) { o.log?.(`the scratch database ${o.db} was not dropped: drop it by hand`, { error: redactUrls((d as Error).message) }); }
    finally { await drop.close(); }
    throw e;
  }
}

export async function download(prefix: string, dir: string, env: Record<string, string | undefined> = process.env, key?: BackupKey): Promise<string> {
  const bucket = backupBucketFromEnv(env);
  if (prefix === "latest") {
    const root = `${(env.BACKUP_PREFIX ?? `postgres/${env.PLATFORM_ENV ?? "dev"}`).replace(/\/+$/, "")}/`;
    const manifests: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const r = await bucket.list({ prefix: root, ...(after ? { startAfter: after } : {}) });
      for (const c of r.contents ?? []) if (c.key.endsWith("/manifest.json")) manifests.push(c.key);
      if (!r.isTruncated || !r.contents?.length) break;
      after = r.contents.at(-1)!.key;
    }
    const newest = manifests.sort().at(-1);
    if (!newest) throw new Error(`no complete backup under ${root}`);
    prefix = newest.slice(0, -"/manifest.json".length);
  }
  const manifest = JSON.parse(await bucket.file(`${prefix}/manifest.json`).text()) as Manifest;
  const files = validateManifestFiles(manifest);
  const configuredKey = key ?? (env.BACKUP_ENCRYPTION_KEY ? backupKey(env.BACKUP_ENCRYPTION_KEY) : undefined);
  const envName = (env.PLATFORM_ENV ?? "").trim().toLowerCase();
  const encryptionRequired = Boolean(configuredKey) || envName !== "dev";
  let k: BackupKey | undefined;
  if (manifest.encryption) {
    if (
      manifest.encryption.alg !== "aes-256-gcm"
      || manifest.encryption.kdf !== "hkdf-sha256"
      || typeof manifest.encryption.keyId !== "string"
      || !manifest.encryption.keyId
    ) {
      throw new Error("invalid backup manifest encryption metadata");
    }
    if (!configuredKey) throw new Error("the backup is encrypted: set BACKUP_ENCRYPTION_KEY");
    k = configuredKey;
    if (k.id !== manifest.encryption.keyId) throw new Error(`BACKUP_ENCRYPTION_KEY is not the key this backup was made with (key id ${manifest.encryption.keyId})`);
  } else if (encryptionRequired) {
    throw new Error(
      configuredKey
        ? "refusing unencrypted backup manifest when BACKUP_ENCRYPTION_KEY is configured"
        : `refusing unencrypted backup manifest outside PLATFORM_ENV=dev (PLATFORM_ENV=${env.PLATFORM_ENV ?? "unset"})`,
    );
  }
  for (const f of files) {
    if (!k) { await writePath(join(dir, f), await bucket.stream(`${prefix}/${f}`)); continue; }
    const enc = join(dir, `${f}.enc`);
    await writePath(enc, await bucket.stream(`${prefix}/${f}.enc`));
    try { await decryptFile(enc, join(dir, f), k); } finally { await rm(enc, { force: true }); }
  }
  const { encryption: _e, ...plain } = manifest;
  await writePath(join(dir, "manifest.json"), JSON.stringify(plain));
  return prefix;
}

if (import.meta.main) {
  const { parseArgs } = await import("node:util");
  const { values: a } = parseArgs({ options: { from: { type: "string" }, r2: { type: "string" }, db: { type: "string" }, "keep-privileges": { type: "boolean", default: false }, roles: { type: "boolean", default: false }, replay: { type: "boolean", default: false }, "source-lost": { type: "boolean", default: false }, "managed-pitr": { type: "boolean", default: false } } });
  const line = (level: string, msg: string, f: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, svc: "restore", ...f }));
  if (a.replay && a["source-lost"]) {
    line("error", "Choose either --replay or --source-lost.");
    process.exit(2);
  }
  if (a["managed-pitr"] && (!a.from || a.r2 || !a["keep-privileges"] || !a.replay || a.roles)) {
    line("error", MANAGED_PITR_INVOCATION);
    process.exit(2);
  }
  const serverUrl = process.env.RESTORE_DATABASE_URL;
  const replayFrom = a.replay ? process.env.RESTORE_SOURCE_DATABASE_URL : undefined;
  if (!serverUrl || !a.db || (!a.from && !a.r2) || (a.replay && !replayFrom)) { line("error", "usage: RESTORE_DATABASE_URL=... [RESTORE_SOURCE_DATABASE_URL=...] restore.ts (--from <dir> | --r2 <prefix>|latest) --db <new scratch database> [--keep-privileges (--replay | --source-lost)] [--managed-pitr] [--roles (another server only)]"); process.exit(2); }
  const tmp = a.from ? undefined : await mkdtemp(join(tmpdir(), "network-restore-"));
  try {
    let dir = a.from!;
    if (tmp) { const p = await download(a.r2!, tmp); dir = tmp; line("info", "downloaded", { prefix: p }); }
    const r = await restore({ serverUrl, db: a.db, dir, keepPrivileges: a["keep-privileges"], roles: a.roles, replayFrom, sourceLost: a["source-lost"], managedPitr: a["managed-pitr"], log: (m, f) => line("warn", m, f) });
    if (a["source-lost"]) line("warn", "source database stated lost: privacy changes after the backup were not replayed; record the lost window", { backupAt: r.manifest.createdAt });
    line(r.mismatches.length ? "error" : "info", "restore checked", {
      db: r.db, backupAt: r.manifest.createdAt, ...manifestCountSummary(r.manifest), mismatches: r.mismatches.length, ms: r.ms,
      ...(r.marketingCheck ? { marketingCheck: r.marketingCheck } : {}),
      ...(r.privacy ? { privacyReplay: r.privacy } : {}),
      ...(r.texts ? { restoredTexts: r.texts } : {}),
      ...(r.mismatches.length ? { first: r.mismatches.slice(0, 10) } : {}),
    });
    process.exitCode = r.mismatches.length ? 1 : 0;
  } catch (e) {
    line("error", "restore failed", { error: redactUrls((e as Error).message) });
    process.exitCode = 1;
  } finally { if (tmp) await rm(tmp, { recursive: true, force: true }); }
}
