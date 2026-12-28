// The backup job and the restore drill on the dev Postgres, with a local
// S3-compatible stub in place of R2 (no real bucket, no network): the dump is encrypted before upload,
// a public bucket is refused before anything is uploaded, a restore decrypts, restores with
// --no-owner --no-privileges into a new database and never changes a role of the source server.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { DEV_PG_PORT } from "../../packages/db/dev-pg.ts";
import { migrations } from "../../packages/db/migrate.ts";
import { dropTestDb, pgAvailable, testDb } from "../../packages/db/test/pg.ts";
import { backup, pgEnv, resolveBackupHeartbeatUrl, upload } from "./backup.ts";
import { assertBucketPrivate, backupKey, backupKeyFromEnv, decryptFile, encryptFile, sameServer, type Manifest } from "./lib.ts";
import { download, restore } from "./restore.ts";
import { fakeBucket } from "./test-fixture.ts";

const T = 180_000;
const KEY = "k".repeat(24) + "-backup-test-key-0123";
const CANARY = "PlainTextCanary4711";
const ADMIN = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/postgres`;
const SCRATCH = `restore_test_${process.pid}`;

/** Role attributes and memberships on the server, keyed by role (other test processes may add their own roles meanwhile). */
async function rolesOfServer(): Promise<Map<string, string>> {
  const a = new SQL({ url: ADMIN, max: 1 });
  try {
    const out = new Map<string, string>();
    for (const r of await a`select rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit,
        (select coalesce(string_agg(m.roleid::regrole::text, ',' order by m.roleid::regrole::text), '') from pg_auth_members m where m.member = r.oid) as member_of
      from pg_roles r` as Record<string, unknown>[]) out.set(String(r.rolname), JSON.stringify(r));
    return out;
  } finally { await a.close(); }
}
/** The roles present before, as they are now: every one unchanged. */
const unchanged = (before: Map<string, string>, after: Map<string, string>) => [...before].filter(([k, v]) => after.has(k) && after.get(k) !== v).map(([k]) => k);

let src: string;
let dir: string;
beforeAll(async () => {
  if (!pgAvailable) return;
  src = await testDb();
  dir = await mkdtemp(join(tmpdir(), "backup-test-"));
  const sql = new SQL({ url: src, max: 1 });
  try {
    for (let i = 0; i < 4; i++) await sql`insert into network.members (app_id, id, name, home_city, account_status, age, joined_at) values ('love', ${`m${i}`}, ${`${CANARY}${i}`}, 'nyc', 'active', ${25 + i}, now())`;
  } finally { await sql.close(); }
}, T);
afterAll(async () => {
  if (!pgAvailable) return;
  const a = new SQL({ url: ADMIN, max: 1 });
  await a.unsafe(`drop database if exists ${SCRATCH} with (force)`).catch(() => {});
  await a.close();
  await dropTestDb();
  await rm(dir, { recursive: true, force: true });
});

describe("backup encryption and the bucket check", () => {
  test("sameServer reads host spellings of one server as one server", () => {
    // A root dot, another loopback address, or a padded port must not let a restore
    // treat its source server as a different one (roles.sql runs server-wide).
    expect(sameServer({ host: "db.example.com.", port: "5432" }, { host: "db.example.com", port: "5432" })).toBe(true);
    expect(sameServer({ host: "localhost.", port: "5432" }, { host: "127.0.0.1", port: "5432" })).toBe(true);
    expect(sameServer({ host: "127.0.0.2", port: "5432" }, { host: "localhost", port: "" })).toBe(true);
    expect(sameServer({ host: "::ffff:7f00:1", port: "5432" }, { host: "[::1]", port: "05432" })).toBe(true);
    expect(sameServer({ host: "0:0:0:0:0:ffff:7f00:0001", port: "5432" }, { host: "127.0.0.1", port: "5432" })).toBe(true);
    expect(sameServer({ host: "0:0:0:0:0:0:0:1", port: "5432" }, { host: "::1", port: "5432" })).toBe(true);
    expect(sameServer({ host: "2001:0db8:0000:0000:0000:0000:0000:0001", port: "5432" }, { host: "2001:db8::1", port: "5432" })).toBe(true);
    expect(sameServer({ host: "0:0:0:0:0:0:0:2", port: "5432" }, { host: "::1", port: "5432" })).toBe(false);
    expect(sameServer({ host: "db.example.com", port: "5433" }, { host: "db.example.com", port: "5432" })).toBe(false);
    expect(sameServer({ host: "other.example.com.", port: "5432" }, { host: "db.example.com", port: "5432" })).toBe(false);
    expect(sameServer({ host: "127.0.0.1", port: "5432" }, { host: "192.168.1.1", port: "5432" })).toBe(false);
  });

  test("a restore refuses endpoint overrides the source check cannot see", async () => {
    const d = await mkdtemp(join(tmpdir(), "backup-endpoint-"));
    const manifest: Manifest = {
      version: 1,
      createdAt: "2026-12-19T00:00:00Z",
      database: "network",
      serverVersion: "18.0",
      pgDump: "pg_dump (PostgreSQL) 18.0",
      files: { dump: "db.dump", roles: "roles.sql" },
      rowCounts: {},
      source: { host: "source.example.com", port: "5432" },
    };
    await writeFile(join(d, "manifest.json"), JSON.stringify(manifest));
    const savedHostaddr = process.env.PGHOSTADDR;
    const savedService = process.env.PGSERVICE;
    try {
      for (const suffix of [
        "?hostaddr=203.0.113.9",
        "?service=prod",
        "?host=decoy.example.com,source.example.com",
        "?host=source.example.com",
        "?port=5433",
        "?host=decoy.example.com&host=source.example.com",
        "?port=5432&port=5433",
        "?user=other",
        "?password=other",
        "?dbname=otherdb",
        "?options=-csearch_path%3Devil",
        "?passfile=/tmp/pgpass",
        "?servicefile=/tmp/svc",
        "?sslcert=/etc/ssl/client.pem&sslcert=/etc/ssl/other.pem",
        "?application_name=x",
        "?connect_timeout=5",
        "?target_session_attrs=read-write",
        "?foo=bar",
        "?SSLMODE=require",
        "?sslmode=require&sslmode=disable",
        "?sslmode=require&user=other",
      ]) {
        await expect(restore({
          serverUrl: `postgres://u:p@decoy.example.com:5432/postgres${suffix}`,
          db: "restore_drill_endpoint",
          dir: d,
          roles: true,
        })).rejects.toThrow(/refusing restore/);
      }
      for (const serverUrl of [
        "postgres://u:p@decoy.example.com,source.example.com:5432/postgres",
        "postgres://u:p@decoy.example.com:5432,source.example.com:5432/postgres",
        "postgres://u:p@decoy.example.com%2Csource.example.com:5432/postgres",
        "postgres://u:p@/postgres",
        "postgres:///postgres?host=/var/run/postgresql",
      ]) {
        await expect(restore({ serverUrl, db: "restore_drill_endpoint", dir: d, roles: true })).rejects.toThrow(/refusing restore/);
      }
      const sslmodeError = await restore({
        serverUrl: "postgres://u:p@decoy.example.com:5432/postgres?sslmode=verify-full&sslrootcert=/etc/ssl/ca.pem&sslcert=/etc/ssl/client.pem&sslkey=/etc/ssl/client.key",
        db: "restore_drill_endpoint",
        dir: join(d, "missing"),
        roles: true,
      }).catch((e: unknown) => e as Error);
      expect(sslmodeError instanceof Error ? sslmodeError.message : "").not.toMatch(/refusing restore/);
      for (const replayFrom of [
        "postgres://u:p@source.example.com:5432/postgres?hostaddr=203.0.113.9",
        "postgres://u:p@source.example.com:5432/postgres?service=prod",
        "postgres://u:p@source.example.com:5432/postgres?options=-csearch_path%3Devil",
      ]) {
        await expect(restore({
          serverUrl: "postgres://u:p@decoy.example.com:5432/postgres",
          db: "restore_drill_endpoint",
          dir: d,
          replayFrom,
        })).rejects.toThrow(/refusing restore/);
        await expect(restore({
          serverUrl: "postgres://u:p@decoy.example.com:5432/postgres",
          db: "restore_drill_endpoint",
          dir: d,
          keepPrivileges: true,
          managedPitr: true,
          replayFrom,
        })).rejects.toThrow(/refusing restore/);
      }
      const inherited = ["PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGPASSWORD", "PGOPTIONS", "PGSSLMODE", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY", "PGSSLCRL", "PGSSLSNI", "PGSSLPASSWORD", "PGCHANNELBINDING", "PGTARGETSESSIONATTRS", "PGCONNECT_TIMEOUT", "PGAPPNAME"];
      const saved = new Map(inherited.map(name => [name, process.env[name]]));
      try {
        for (const name of inherited) {
          for (const other of inherited) delete process.env[other];
          process.env[name] = "inherited";
          await expect(restore({
            serverUrl: "postgres://u:p@decoy.example.com:5432/postgres",
            db: "restore_drill_endpoint",
            dir: d,
            roles: true,
          })).rejects.toThrow(new RegExp(`clear .*${name}`));
        }
      } finally {
        for (const [name, value] of saved) {
          if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
      }
    } finally {
      if (savedHostaddr === undefined) delete process.env.PGHOSTADDR; else process.env.PGHOSTADDR = savedHostaddr;
      if (savedService === undefined) delete process.env.PGSERVICE; else process.env.PGSERVICE = savedService;
      await rm(d, { recursive: true, force: true });
    }
  });

  test("pgEnv carries the libpq parameters of the URL, not only sslmode", () => {
    const env = pgEnv("postgres://u:p@db.example.com:5432/app?sslmode=verify-full&sslrootcert=/etc/ssl/ca.pem&sslcert=/etc/ssl/client.pem&sslkey=/etc/ssl/client.key&connect_timeout=5&application_name=network-backup");
    expect(env.PGSSLMODE).toBe("verify-full");
    expect(env.PGSSLROOTCERT).toBe("/etc/ssl/ca.pem");
    expect(env.PGSSLCERT).toBe("/etc/ssl/client.pem");
    expect(env.PGSSLKEY).toBe("/etc/ssl/client.key");
    expect(env.PGCONNECT_TIMEOUT).toBe("5");
    expect(env.PGAPPNAME).toBe("network-backup");
    expect(pgEnv("postgres:///app?host=/var/run/postgresql").PGHOST).toBe("/var/run/postgresql");
    for (const [param, name] of [
      ["sslmode", "PGSSLMODE"], ["sslrootcert", "PGSSLROOTCERT"], ["sslcert", "PGSSLCERT"], ["sslkey", "PGSSLKEY"],
      ["sslcrl", "PGSSLCRL"], ["sslsni", "PGSSLSNI"], ["connect_timeout", "PGCONNECT_TIMEOUT"], ["options", "PGOPTIONS"],
      ["application_name", "PGAPPNAME"], ["channel_binding", "PGCHANNELBINDING"],
      ["target_session_attrs", "PGTARGETSESSIONATTRS"], ["hostaddr", "PGHOSTADDR"],
      ["sslpassword", "PGSSLPASSWORD"], ["passfile", "PGPASSFILE"], ["service", "PGSERVICE"],
    ] as const) expect(pgEnv("postgres://u:p@db.example.com/app?" + param + "=value")[name]).toBe("value");
    expect(pgEnv("postgres://u:p@db.example.com:5432/app?port=6432&user=other&dbname=otherdb")).toMatchObject({
      PGPORT: "6432", PGUSER: "other", PGDATABASE: "otherdb",
    });
    expect(pgEnv("postgres://u:p@db.example.com:5432/app?host=&port=&dbname=&user=&password=")).toEqual({
      PGHOST: "db.example.com", PGPORT: "5432", PGDATABASE: "app", PGUSER: "u", PGPASSWORD: "p",
    });
    expect(pgEnv("postgres://u:p@db.example.com/app")).toEqual({
      PGHOST: "db.example.com", PGPORT: "5432", PGDATABASE: "app", PGUSER: "u", PGPASSWORD: "p",
    });
  });

  test("the key: at least 32 bytes; staging and production refuse to upload without one; dev may", () => {
    expect(() => backupKey("short")).toThrow(/at least 32 bytes/);
    expect(() => backupKeyFromEnv({ PLATFORM_ENV: "production" })).toThrow(/BACKUP_ENCRYPTION_KEY/);
    expect(() => backupKeyFromEnv({ PLATFORM_ENV: "staging" })).toThrow(/BACKUP_ENCRYPTION_KEY/);
    expect(() => backupKeyFromEnv({})).toThrow(/BACKUP_ENCRYPTION_KEY/);
    expect(backupKeyFromEnv({ PLATFORM_ENV: "dev" })).toBeUndefined();
    expect(backupKeyFromEnv({ PLATFORM_ENV: "production", BACKUP_ENCRYPTION_KEY: KEY })!.id).toBe(backupKey(KEY).id);
  });

  test("backup Dockerfile, dockerignore, and railway.toml package all restore and migration dependencies", async () => {
    const dockerfile = await readFile(new URL("./Dockerfile", import.meta.url), "utf8");
    const dockerignore = await readFile(new URL("./Dockerfile.dockerignore", import.meta.url), "utf8");
    const railwayToml = await readFile(new URL("./railway.toml", import.meta.url), "utf8");
    const unignored = dockerignore
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("!"))
      .map((line) => line.slice(1).replace(/\/$/, ""));
    const copiedDirs = ["packages/core", "packages/blooio", "packages/platform", "packages/db"];
    const crossPkgSql = [
      "packages/network/db/network-state.sql",
      "packages/mcp/db/oauth.sql",
      "packages/notify/db/schema.sql",
      "packages/notify/db/retention.sql",
    ];
    for (const entry of [...copiedDirs, ...crossPkgSql]) {
      expect(unignored).toContain(entry);
      expect(dockerfile).toContain(`COPY ${entry} ./${entry}`);
      expect(dockerfile).toContain(`/app/${entry} ./${entry}`);
    }
    const repoRoot = resolve(import.meta.dirname, "../..");
    const allMigrations = migrations();
    expect(allMigrations.length).toBeGreaterThan(5);
    const coveredBy = (rel: string, entries: string[]) =>
      entries.some(e => rel === e || rel.startsWith(`${e}/`));
    const stage1Copies = [...dockerfile.matchAll(/^COPY (?!\-\-from=)([^\s]+) \.\/([^\s]+)$/gm)].map(m => m[1]!);
    const stage2Copies = [...dockerfile.matchAll(/^COPY --from=dependencies --chown=postgres:postgres \/app\/([^\s]+) \.\/([^\s]+)$/gm)].map(m => m[1]!);
    for (const m of allMigrations) {
      const rel = relative(repoRoot, m.file).replaceAll("\\", "/");
      expect(coveredBy(rel, unignored), `${rel} missing from Dockerfile.dockerignore`).toBe(true);
      expect(coveredBy(rel, stage1Copies), `${rel} missing from Dockerfile stage 1`).toBe(true);
      expect(coveredBy(rel, stage2Copies), `${rel} missing from Dockerfile stage 2`).toBe(true);
    }
    for (const pattern of ["packages/blooio/**", "packages/platform/**", "packages/db/**"]) {
      expect(railwayToml).toContain(pattern);
    }
    expect(resolveBackupHeartbeatUrl("https://hc-ping.com/abc-123")).toBe("https://hc-ping.com/abc-123");
    for (const bad of [
      "http://hc-ping.com/abc",
      "https://user:pass@hc-ping.com/abc",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.2/ping",
      "https://[::ffff:127.0.0.1]/ping",
      "https://[64:ff9b::169.254.169.254]/ping",
      "https://[64:ff9b:1::127.0.0.1]/ping",
      "https://localhost./ping",
    ]) {
      expect(resolveBackupHeartbeatUrl(bad), bad).toBeUndefined();
    }
    expect(resolveBackupHeartbeatUrl("https://127.0.0.1:4443/ping", { PLATFORM_ENV: "dev" })).toBe("https://127.0.0.1:4443/ping");
    expect(resolveBackupHeartbeatUrl("http://127.0.0.1:4443/ping", { PLATFORM_ENV: "dev" })).toBeUndefined();
    expect(resolveBackupHeartbeatUrl("https://127.0.0.1:4443/ping", { PLATFORM_ENV: "staging" })).toBeUndefined();
    expect(resolveBackupHeartbeatUrl("https://127.0.0.1:4443/ping", { PLATFORM_ENV: "production" })).toBeUndefined();
    const migrationFile = new URL("../../packages/db/migrations/0114_outbound_quiet_hold.sql", import.meta.url);
    expect((await readFile(migrationFile, "utf8")).length).toBeGreaterThan(0);
  });

  test("download refuses unencrypted downgrade when key is configured or PLATFORM_ENV !== dev, and blocks manifest path traversal", async () => {
    const b = await fakeBucket("ntwrk-backups-sec");
    const dlDir = await mkdtemp(join(tmpdir(), "backup-sec-dl-"));
    try {
      const baseManifest: Manifest = {
        version: 1,
        createdAt: "2026-12-01T00:00:00Z",
        database: "network",
        serverVersion: "18.0",
        pgDump: "pg_dump (PostgreSQL) 18.0",
        files: { dump: "db.dump" },
        rowCounts: {},
      };
      // 1. Plaintext downgrade refused when BACKUP_ENCRYPTION_KEY is set (even in dev) or when PLATFORM_ENV !== dev.
      b.objects.set("postgres/prod/plain/manifest.json", Buffer.from(JSON.stringify(baseManifest)));
      b.objects.set("postgres/prod/plain/db.dump", Buffer.from("PGDMP"));
      await expect(download("postgres/prod/plain", dlDir, { ...b.env, PLATFORM_ENV: "production" })).rejects.toThrow(/refusing unencrypted backup manifest/);
      await expect(download("postgres/prod/plain", dlDir, { ...b.env, PLATFORM_ENV: "dev", BACKUP_ENCRYPTION_KEY: KEY })).rejects.toThrow(/refusing unencrypted backup manifest/);
      await expect(download("postgres/prod/plain", dlDir, { ...b.env })).rejects.toThrow(/refusing unencrypted backup manifest/);
      // Allowed only in explicit dev without a key.
      await expect(download("postgres/prod/plain", dlDir, { ...b.env, PLATFORM_ENV: "dev" })).resolves.toBe("postgres/prod/plain");

      // 2. Manifest path traversal refused for both dump and roles.
      const badDump: Manifest = { ...baseManifest, files: { dump: "../escape.dump" } };
      b.objects.set("postgres/dev/bad-dump/manifest.json", Buffer.from(JSON.stringify(badDump)));
      await expect(download("postgres/dev/bad-dump", dlDir, { ...b.env, PLATFORM_ENV: "dev" })).rejects.toThrow(/unexpected manifest dump filename/);

      const badRoles: Manifest = { ...baseManifest, files: { dump: "db.dump", roles: "../../etc/passwd" } };
      b.objects.set("postgres/dev/bad-roles/manifest.json", Buffer.from(JSON.stringify(badRoles)));
      await expect(download("postgres/dev/bad-roles", dlDir, { ...b.env, PLATFORM_ENV: "dev" })).rejects.toThrow(/unexpected manifest roles filename/);
    } finally {
      await b.stop();
      await rm(dlDir, { recursive: true, force: true });
    }
  });

  test("a file round-trips; a wrong key or one changed byte does not decrypt", async () => {
    const d = await mkdtemp(join(tmpdir(), "backup-enc-"));
    try {
      const plain = Buffer.concat([Buffer.from(CANARY), Buffer.alloc(200_000, 7)]);
      await writeFile(join(d, "p"), plain);
      await encryptFile(join(d, "p"), join(d, "e"), backupKey(KEY));
      const enc = await readFile(join(d, "e"));
      expect(enc.includes(Buffer.from(CANARY))).toBe(false);
      await decryptFile(join(d, "e"), join(d, "out"), backupKey(KEY));
      expect((await readFile(join(d, "out"))).equals(plain)).toBe(true);
      expect(await decryptFile(join(d, "e"), join(d, "bad"), backupKey("x".repeat(40))).then(() => "ok", e => String(e.message))).toMatch(/could not decrypt/);
      enc[100] = enc[100]! ^ 1;
      await writeFile(join(d, "e2"), enc);
      expect(await decryptFile(join(d, "e2"), join(d, "bad2"), backupKey(KEY)).then(() => "ok", e => String(e.message))).toMatch(/could not decrypt/);
      // An empty file too.
      await writeFile(join(d, "empty"), "");
      await encryptFile(join(d, "empty"), join(d, "empty.e"), backupKey(KEY));
      await decryptFile(join(d, "empty.e"), join(d, "empty.out"), backupKey(KEY));
      expect((await readFile(join(d, "empty.out"))).length).toBe(0);
    } finally { await rm(d, { recursive: true, force: true }); }
  });

  test.skipIf(!pgAvailable)("a public bucket is refused before anything is uploaded", async () => {
    const b = await fakeBucket("ntwrk-backups-public");
    b.state.public = true;
    try {
      const r = await backup({ url: src, outDir: join(dir, "public"), roles: false });
      const err = await upload(r.dir, r.manifest, "postgres/production/20261009T000000Z", b.env, backupKey(KEY)).then(() => "uploaded", e => String(e.message));
      expect(err).toMatch(/readable without credentials/);
      expect([...b.objects.keys()]).toEqual([]);
    } finally { await b.stop(); }
  }, T);

  for (const status of [429, 503]) test.skipIf(!pgAvailable)(`an inconclusive privacy probe (HTTP ${status}) prevents backup upload`, async () => {
    const b = await fakeBucket(`ntwrk-backups-error-${status}`);
    b.state.unsignedStatus = status;
    try {
      const r = await backup({ url: src, outDir: join(dir, `error-${status}`), roles: false });
      await expect(upload(r.dir, r.manifest, "postgres/production/20261009T000000Z", b.env, backupKey(KEY))).rejects.toThrow("privacy check inconclusive");
      expect([...b.objects.keys()]).toEqual([]);
    } finally { await b.stop(); }
  }, T);

  test("Cloudflare R2 unauthenticated S3 HTTP 400 (InvalidArgument Authorization) confirms private; other HTTP 400s fail closed", async () => {
    const r2AuthXml = '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InvalidArgument</Code><Message>Authorization</Message></Error>';
    const b = await fakeBucket("ntwrk-backups-r2-400");
    try {
      // 1. R2 S3 endpoint unauthenticated 400 InvalidArgument Authorization -> accepted as private.
      b.state.unsignedStatus = 400;
      b.state.unsignedBody = r2AuthXml;
      await expect(assertBucketPrivate({ prefix: "postgres/production", env: b.env })).resolves.toBeUndefined();
      expect([...b.objects.keys()]).toEqual([]);

      // 2. Generic / non-auth HTTP 400 on the S3 endpoint -> refused fail-closed.
      b.state.unsignedBody = "Bad Request";
      await expect(assertBucketPrivate({ prefix: "postgres/production", env: b.env })).rejects.toThrow(/privacy check inconclusive \(HTTP 400/);
      expect([...b.objects.keys()]).toEqual([]);

      // 3. Different S3 XML error code on HTTP 400 -> refused fail-closed.
      b.state.unsignedBody = '<?xml version="1.0" encoding="UTF-8"?><Error><Code>MalformedXML</Code><Message>Bad request</Message></Error>';
      await expect(assertBucketPrivate({ prefix: "postgres/production", env: b.env })).rejects.toThrow(/privacy check inconclusive \(HTTP 400/);
      expect([...b.objects.keys()]).toEqual([]);

      // 4. HTTP 400 on BACKUP_PUBLIC_PROBE_URLS (non-S3 public base) -> refused fail-closed even with R2 XML.
      b.state.unsignedBody = r2AuthXml;
      const probeEnv = { ...b.env, BACKUP_PUBLIC_PROBE_URLS: "https://pub.example.r2.dev" };
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith("https://pub.example.r2.dev/")) return new Response(r2AuthXml, { status: 400 });
        return fetch(input, init);
      };
      await expect(assertBucketPrivate({ prefix: "postgres/production", env: probeEnv, fetch: fakeFetch })).rejects.toThrow(/privacy check inconclusive \(HTTP 400/);
      expect([...b.objects.keys()]).toEqual([]);
    } finally { await b.stop(); }
  });
});

describe("backup and restore drill", () => {
  test.skipIf(!pgAvailable)("encrypted upload; download decrypts; restore into a new database with --no-owner --no-privileges; no role on the server changes", async () => {
    const b = await fakeBucket("ntwrk-backups");
    const prefix = "postgres/production/20261009T071500Z";
    try {
      const r = await backup({ url: src, outDir: join(dir, "bk") });
      expect(r.manifest.source).toEqual({ host: "localhost", port: String(DEV_PG_PORT), systemId: expect.stringMatching(/^\d+$/) });
      const keys = await upload(r.dir, r.manifest, prefix, b.env, backupKey(KEY));
      expect(keys.map(k => k.slice(prefix.length + 1))).toEqual(["db.dump.enc", ...(r.manifest.files.roles ? ["roles.sql.enc"] : []), "manifest.json"]);
      // What the bucket holds: no plain dump, no member name, no probe object left behind.
      expect([...b.objects.keys()].every(k => !k.includes("privacy-probe"))).toBe(true);
      const stored = Buffer.from(b.objects.get(`${prefix}/db.dump.enc`)!);
      expect(stored.subarray(0, 5).toString()).not.toBe("PGDMP");
      expect(stored.includes(Buffer.from(CANARY))).toBe(false);
      const manifest = JSON.parse(Buffer.from(b.objects.get(`${prefix}/manifest.json`)!).toString()) as Manifest;
      expect(manifest.encryption).toEqual({ alg: "aes-256-gcm", kdf: "hkdf-sha256", keyId: backupKey(KEY).id });

      // A download needs the key, and the right one.
      const wrong = await mkdtemp(join(tmpdir(), "backup-dl-"));
      expect(await download(prefix, wrong, { ...b.env, BACKUP_ENCRYPTION_KEY: undefined }).then(() => "ok", e => String(e.message))).toMatch(/set BACKUP_ENCRYPTION_KEY/);
      expect(await download(prefix, wrong, { ...b.env, BACKUP_ENCRYPTION_KEY: "y".repeat(40) }).then(() => "ok", e => String(e.message))).toMatch(/not the key/);
      await rm(wrong, { recursive: true, force: true });
      const dl = join(dir, "dl");
      await mkdir(dl, { recursive: true });
      await download(prefix, dl, { ...b.env, BACKUP_ENCRYPTION_KEY: KEY });
      expect((await readFile(join(dl, "db.dump"))).subarray(0, 5).toString()).toBe("PGDMP");

      const before = await rolesOfServer();
      const srcDb = new URL(src).pathname.slice(1);
      // The source's own database on its own server, and roles.sql on the source server: refused before anything runs.
      expect(await restore({ serverUrl: ADMIN, db: srcDb, dir: dl }).then(() => "restored", e => String(e.message))).toMatch(/refusing/);
      expect(await restore({ serverUrl: ADMIN, db: SCRATCH, dir: dl, roles: true }).then(() => "restored", e => String(e.message))).toMatch(/refusing --roles/);
      const res = await restore({ serverUrl: ADMIN, db: SCRATCH, dir: dl });
      expect(res.mismatches).toEqual([]);
      expect(unchanged(before, await rolesOfServer())).toEqual([]);
      // --no-owner: every restored table belongs to the login that ran the restore, not to the source's roles.
      const s = new SQL({ url: res.url, max: 1 });
      try {
        const owners = (await s`select distinct tableowner from pg_tables where schemaname in ('network', 'platform')`).map((x: any) => x.tableowner);
        expect(owners).toEqual([process.env.USER ?? "postgres"]);
        const [{ n }] = await s`select count(*)::int as n from network.members where name like ${`${CANARY}%`}`;
        expect(n).toBe(4);
      } finally { await s.close(); }
    } finally { await b.stop(); }
  }, T);
});
