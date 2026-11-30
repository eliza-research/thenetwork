// Integration: the boot gates of the process entries (Wave 4 boot_config hardening).
// Each case starts the real entry (deploy/backend/server.ts or packages/network/service/main.ts)
// against an isolated database on dev Postgres (:54339). Sends are dry-run. Skipped without Postgres.
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { spawnProcess } from "../../packages/core/src/runtime/process.ts";
import { migrate } from "../../packages/db/migrate.ts";
import { dropDb, emptyDb, migratedDb, pgAvailable } from "../../packages/platform/test/pg.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

const REPO = resolve(import.meta.dirname, "../..");
const OTP = { OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "ACfake", TWILIO_AUTH_TOKEN: "fake", TWILIO_VERIFY_SERVICE_SID: "VAfake" };
const urls: string[] = [];
const DEPLOYED = {
  ...OTP,
  TURNSTILE_SECRET_KEY: "fixture",
  TURNSTILE_SITE_KEY: "fixture-site",
  PLATFORM_PROXY_SECRET: "s".repeat(40),
  PLATFORM_HASH_KEY: "h".repeat(40),
  PLATFORM_SESSION_SECRET: "e".repeat(40),
  LEAK_LABEL_KEY: "l".repeat(40),
  SERVICE_TURN_SECRET: "t".repeat(40),
  NETWORK_SERVICE_TOKENS: `admin@*:${"a".repeat(40)}`,
  SURPLUS_API_KEY: "synthetic-surplus-key",
  SURPLUS_BASE_URL: "http://127.0.0.1:9/v1",
  OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
  PHOTO_STORAGE: "r2",
  R2_ENDPOINT: "http://127.0.0.1:9",
  R2_BUCKET: "fixture",
  R2_ACCESS_KEY_ID: "fixture",
  R2_SECRET_ACCESS_KEY: "fixture",
};
const PRODUCTION = {
  ...DEPLOYED, PLATFORM_ENV: "production", CLOUDFLARE_AI_TOKEN: "synthetic-ai-token", CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
};

async function run(entry: string[], extra: Record<string, string | undefined>, ms = 60_000) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR, ...extra };
  const proc = spawnProcess([process.execPath, "--import", "tsx", ...entry], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
  let killed = false;
  const timer = setTimeout(() => { killed = true; proc.kill("SIGKILL"); }, ms);
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  return { code: killed ? null : code, logs: out + err };
}

describe.skipIf(!pgAvailable)("boot gates of the process entries", () => {
  afterAll(async () => { for (const u of urls) await dropDb(u); });

  test("Q-boot_config-W4-1: server.ts refuses PLATFORM_ENV=dev with NODE_ENV=production", async () => {
    const url = await migratedDb("bootw4_devprod");
    urls.push(url);
    const r = await run(["deploy/backend/server.ts"], {
      ...OTP, PLATFORM_ENV: "dev", NODE_ENV: "production", DATABASE_URL: url, PLATFORM_HASH_KEY: "h".repeat(40), TURNSTILE_SECRET_KEY: "fake",
      PORT: "0", BACKEND_STAFF: "off", TICK_MS: "3600000",
    });
    expect(r.code).toBe(1);
    expect(r.logs).toMatch(/start failed.*a NODE_ENV other than production when PLATFORM_ENV=dev/);
  }, 120_000);

  test("Q-boot_config-W4-3: main.ts refuses production with a superuser service login", async () => {
    const url = await migratedDb("bootw4_main");
    urls.push(url);
    const sql = new SQL({ url, max: 1 });
    try { await sql`update platform.settings set value = 'production' where key = 'environment'`; } finally { await sql.close(); }
    const superuser = await run(["packages/network/service/main.ts", "--once", "--dry-run"], { ...PRODUCTION, DATABASE_URL: url });
    expect(superuser.code).toBe(1);
    expect(superuser.logs).toMatch(/refusing to start.*superuser/);
  }, 120_000);

  describe("deployed backend startup against real database roles", () => {
    const prefix = `bootw4_${process.pid}`;
    const bypass = `${prefix}_bypass`;
    const owner = `${prefix}_owner`;
    const member = `${prefix}_member`;
    const restricted = `${prefix}_restricted`;
    const events = `${prefix}_events`;
    let url = "";
    const login = (role: string) => Object.assign(new URL(url), { username: role }).toString();

    beforeAll(async () => {
      url = await emptyDb("bootw4_backend");
      await migrate(url, { lockTimeout: "5s" });
      const sql = new SQL({ url, max: 1 });
      try {
        await sql`update platform.settings set value = 'staging' where key = 'environment'`;
        await sql.unsafe(`create role ${bypass} login nosuperuser bypassrls`);
        await sql.unsafe(`create role ${owner} nologin nosuperuser nobypassrls`);
        await sql.unsafe(`create role ${member} login nosuperuser nobypassrls inherit`);
        await sql.unsafe(`create role ${restricted} login nosuperuser nobypassrls`);
        await sql.unsafe(`create role ${events} login nosuperuser nobypassrls`);
        await sql.unsafe(`grant network_service to ${bypass}, ${member}, ${restricted}`);
        await sql.unsafe(`grant network_public_event_ingest to ${events}`);
        await sql.unsafe(`grant ${owner} to ${member}`);
        await sql.unsafe(`alter table network.network_state owner to ${owner}`);
      } finally {
        await sql.close();
      }
    }, 120_000);

    afterAll(async () => {
      if (!url) return;
      await dropDb(url);
      const admin = new SQL({ url: new URL("/postgres", url).toString(), max: 1 });
      try {
        await admin.unsafe(`drop role if exists ${bypass}, ${member}, ${restricted}, ${events}, ${owner}`);
      } finally {
        await admin.close();
      }
    }, 120_000);

    const start = (databaseUrl: string, extra: Record<string, string> = {}) => run(["deploy/backend/server.ts"], {
      ...DEPLOYED,
      PLATFORM_ENV: "staging",
      DATABASE_URL: databaseUrl,
      MIGRATE_ON_BOOT: "0",
      NETWORK_PUBLIC_EVENTS_DATABASE_URL: login(events),
      PORT: "0",
      BACKEND_STAFF: "off",
      TICK_MS: "3600000",
      ...extra,
    });

    test.each([
      { role: "superuser", loginRole: null, error: /refusing to start.*superuser/ },
      { role: "BYPASSRLS", loginRole: bypass, error: /refusing to start.*BYPASSRLS/ },
      { role: "member of the table owner", loginRole: member, error: /refusing to start.*owns .*platform or network tables/ },
    ])("refuses a $role service login before listening", async ({ loginRole, error }) => {
      const result = await start(loginRole === null ? url : login(loginRole));
      expect(result.logs).toMatch(error);
      expect(result.code).toBe(1);
      expect(result.logs).not.toContain('"msg":"listening"');
    }, 120_000);

    test("refuses a dev-only MCP private pilot with a restricted staging login", async () => {
      const result = await start(login(restricted), { MCP_PRIVATE_OPENAI_APPS: "slop" });
      expect(result.logs).toMatch(/start failed.*MCP_PRIVATE_OPENAI_APPS is for an owned dev runtime only/);
      expect(result.code).toBe(1);
      expect(result.logs).not.toContain('"msg":"listening"');
    }, 120_000);
  });

  test("W3-458: main.ts takes DATABASE_URL when NETWORK_DATABASE_URL is empty, as the gate does", async () => {
    const url = await migratedDb("bootw4_blankurl");
    urls.push(url);
    const r = await run(["packages/network/service/main.ts", "--once", "--dry-run"], { PLATFORM_ENV: "dev", NETWORK_DATABASE_URL: "", DATABASE_URL: url });
    expect(r.logs).not.toMatch(/set NETWORK_DATABASE_URL/);
    expect(r.code).toBe(0);
  }, 120_000);
});
