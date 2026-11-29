import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { replayPrivacy } from "../../../deploy/backup/privacy-replay.ts";
import { createPublicApi } from "../src/api.ts";
import { APPS, type AppId } from "../src/apps.ts";
import { bootConfigProblems } from "../src/env.ts";
import { DevConsoleProvider, devOtpCodeFromEnv, otpProviderFromEnv } from "../src/otp.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { MemoryPeopleStore } from "../src/store.ts";
import { CloudflareTurnstile, DevTurnstileBypass, devTurnstileBypassFromEnv, turnstileFromEnv } from "../src/turnstile.ts";
import { resolveDevClientIp, serveSite } from "../../../scripts/sites-dev.ts";
import { site } from "../../../sites/sites.ts";
import { dropDb, migratedDb, pgAvailable } from "./pg.ts";

const pgUrls: string[] = [];
afterAll(async () => {
  for (const url of pgUrls) await dropDb(url);
});

describe("fail-closed local dev OTP & Turnstile bypasses", () => {
  test("PLATFORM_DEV_OTP_CODE works for synthetic 555-01xx numbers in dev while exercising real OtpService limits & attempts", async () => {
    const store = new MemoryPeopleStore();
    let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
    const env = { PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: "246810" };
    const otp = otpProviderFromEnv(env);
    expect(otp).toBeInstanceOf(DevConsoleProvider);

    const api = createPublicApi({
      store,
      otp,
      env,
      now: () => clock,
      minStartMs: 0,
      minVerifyMs: 0,
      ipOf: req => req.headers.get("x-real-ip") ?? "127.0.0.1",
      log: () => {},
    });

    const post = async (path: string, body: unknown, ip = "127.0.0.11") => {
      const res = (await api.fetch(
        new Request(`http://localhost:5104${path}`, {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json", "x-real-ip": ip },
          body: JSON.stringify(body),
        }),
      ))!;
      return { status: res.status, body: await res.json(), setCookie: res.headers.get("set-cookie") ?? "" };
    };

    const synthetic = "+12125550101";
    expect((await post("/api/auth/otp/start", { phone: synthetic })).status).toBe(200);
    expect((await post("/api/auth/otp/verify", { phone: synthetic, code: "999999" })).status).toBe(400);
    const ok = await post("/api/auth/otp/verify", { phone: synthetic, code: "246810" });
    expect(ok.status).toBe(200);
    expect(ok.setCookie).toMatch(/^sid_friends=/);
    expect((await post("/api/auth/otp/verify", { phone: synthetic, code: "246810" })).status).toBe(400);

    clock += 31_000;
    const locked = "+12125550102";
    expect((await post("/api/auth/otp/start", { phone: locked })).status).toBe(200);
    for (let i = 0; i < 5; i++) {
      expect((await post("/api/auth/otp/verify", { phone: locked, code: "000001" })).status).toBe(400);
    }
    expect((await post("/api/auth/otp/verify", { phone: locked, code: "246810" })).status).toBe(400);

    const realPhone = "+12125551234";
    expect((await post("/api/auth/otp/start", { phone: realPhone })).status).toBe(200);
    expect((await post("/api/auth/otp/verify", { phone: realPhone, code: "246810" })).status).toBe(400);
  });

  test("PLATFORM_DEV_OTP_CODE is refused outside PLATFORM_ENV=dev, on invalid format, or with a real OTP_PROVIDER", () => {
    expect(() => devOtpCodeFromEnv({ PLATFORM_ENV: "staging", PLATFORM_DEV_OTP_CODE: "246810" })).toThrow(/refused/);
    expect(() => devOtpCodeFromEnv({ PLATFORM_ENV: "production", PLATFORM_DEV_OTP_CODE: "246810" })).toThrow(/refused/);
    expect(() => devOtpCodeFromEnv({ PLATFORM_ENV: "dev", NODE_ENV: "production", PLATFORM_DEV_OTP_CODE: "246810" })).toThrow(/refused/);
    expect(() => devOtpCodeFromEnv({ PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: "1234" })).toThrow(/6-digit/);
    expect(() => otpProviderFromEnv({ PLATFORM_ENV: "dev", OTP_PROVIDER: "twilio", PLATFORM_DEV_OTP_CODE: "246810" })).toThrow(/cannot be combined/);

    const stagingProblems = bootConfigProblems({
      PLATFORM_ENV: "staging",
      PLATFORM_DEV_OTP_CODE: "246810",
      PLATFORM_DEV_BYPASS_TURNSTILE: "1",
      PLATFORM_DEV_TEST_IP_HEADER: "1",
    });
    expect(stagingProblems.join("; ")).toContain("unset PLATFORM_DEV_OTP_CODE (dev only)");
    expect(stagingProblems.join("; ")).toContain("unset PLATFORM_DEV_BYPASS_TURNSTILE (dev only)");
    expect(stagingProblems.join("; ")).toContain("unset PLATFORM_DEV_TEST_IP_HEADER (dev only)");
  });

  test("PLATFORM_DEV_BYPASS_TURNSTILE=1 overrides Turnstile only in dev and fails closed outside dev", async () => {
    const devEnv = { PLATFORM_ENV: "dev", TURNSTILE_SECRET_KEY: "real-secret", PLATFORM_DEV_BYPASS_TURNSTILE: "1" };
    expect(devTurnstileBypassFromEnv(devEnv)).toBe(true);
    expect(turnstileFromEnv(devEnv)).toBeInstanceOf(DevTurnstileBypass);

    const api = createPublicApi({
      store: new MemoryPeopleStore(),
      otp: new DevConsoleProvider(devEnv, () => {}),
      turnstile: new CloudflareTurnstile("real-secret", async () => new Response(JSON.stringify({ success: false }))),
      env: devEnv,
      minStartMs: 0,
      minVerifyMs: 0,
      log: () => {},
    });
    const res = (await api.fetch(
      new Request("http://localhost:5104/api/auth/otp/start", {
        method: "POST",
        headers: { host: "localhost:5104", "content-type": "application/json" },
        body: JSON.stringify({ phone: "+12125550103" }),
      }),
    ))!;
    expect(res.status).toBe(200);

    expect(() => devTurnstileBypassFromEnv({ PLATFORM_ENV: "staging", PLATFORM_DEV_BYPASS_TURNSTILE: "1" })).toThrow(/refused/);
    expect(() => devTurnstileBypassFromEnv({ PLATFORM_ENV: "production", PLATFORM_DEV_BYPASS_TURNSTILE: "1" })).toThrow(/refused/);
    expect(() => devTurnstileBypassFromEnv({ PLATFORM_ENV: "dev", NODE_ENV: "production", PLATFORM_DEV_BYPASS_TURNSTILE: "1" })).toThrow(/refused/);
    expect(() => devTurnstileBypassFromEnv({ PLATFORM_ENV: "dev", PLATFORM_DEV_BYPASS_TURNSTILE: "true" })).toThrow(/"1"/);
  });
});

describe("sites-dev loopback IP override and /_t + /r/* telemetry routing", () => {
  test("resolveDevClientIp enforces dev env and strict loopback IPv4 range", () => {
    const reqLoopback = new Request("http://127.0.0.1:5104/api/auth/otp/start", { headers: { "x-test-client-ip": "127.0.0.14" } });
    const reqExternal = new Request("http://127.0.0.1:5104/api/auth/otp/start", { headers: { "x-test-client-ip": "203.0.113.5" } });
    expect(resolveDevClientIp(reqLoopback, { PLATFORM_ENV: "dev" })).toBe("127.0.0.1");
    expect(resolveDevClientIp(reqLoopback, { PLATFORM_ENV: "dev", PLATFORM_DEV_TEST_IP_HEADER: "1" })).toBe("127.0.0.14");
    expect(resolveDevClientIp(reqExternal, { PLATFORM_ENV: "dev", PLATFORM_DEV_TEST_IP_HEADER: "1" })).toBe("127.0.0.1");
    expect(() => resolveDevClientIp(reqLoopback, { PLATFORM_ENV: "staging", PLATFORM_DEV_TEST_IP_HEADER: "1" })).toThrow(/refused/);
  });

  test("serveSite routes /_t (204) and /r/* (302) through deploy/router.ts and forwards to dev telemetry sink", async () => {
    const received: Record<string, unknown>[] = [];
    const sink = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push((await req.json()) as Record<string, unknown>);
        return new Response(null, { status: 204 });
      },
    });
    const outdir = mkdtempSync(join(tmpdir(), "sites-dev-telemetry-"));
    writeFileSync(join(outdir, "index.html"), "<!doctype html><html><body>ok</body></html>");
    const devSite = await serveSite(site("slop"), {
      port: 0,
      apiOrigin: sink.url.origin,
      outdir,
      proxySecret: "",
      telemetrySinkUrl: `${sink.url.origin}/api/dev/telemetry-sink`,
      env: { PLATFORM_ENV: "dev", PLATFORM_DEV_TEST_IP_HEADER: "1" },
    });
    try {
      const beacon = await fetch(`${devSite.url.origin}/_t`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: devSite.url.origin,
          "sec-fetch-site": "same-origin",
          "x-test-client-ip": "127.0.0.12",
        },
        body: JSON.stringify({ event: "site_visit", path: "/", utmSource: "qr", utmCampaign: "nyc_live" }),
      });
      expect(beacon.status).toBe(204);

      const shortlink = await fetch(`${devSite.url.origin}/r/COAST-SOHO-001`, { redirect: "manual" });
      expect(shortlink.status).toBe(302);
      expect(shortlink.headers.get("location")).toBe("/?qr=COAST-SOHO-001");

      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received[0]).toMatchObject({ event: "site_visit", app: "slop", utmCampaign: "nyc_live" });
      expect(received[1]).toMatchObject({ event: "qr_scan", app: "slop", qrBatch: "COAST-SOHO-001" });
    } finally {
      await devSite.stop(true);
      await sink.stop(true);
      rmSync(outdir, { recursive: true, force: true });
    }
  });
});

describe("browser join attribution forwarding & under-13 clearing", () => {
  test("POST /api/join carries attribution on adult join and clears/blocks on under-13 refusal", async () => {
    const store = new MemoryPeopleStore();
    const recorded: unknown[] = [];
    const env = { PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: "246810" };
    const api = createPublicApi({
      store,
      otp: otpProviderFromEnv(env),
      env,
      minStartMs: 0,
      minVerifyMs: 0,
      onJoinAttribution: ctx => {
        recorded.push(ctx);
      },
      log: () => {},
    });

    const req = async (app: AppId, port: number, path: string, body: unknown, cookie?: string) => {
      const res = (await api.fetch(
        new Request(`http://localhost:${port}${path}`, {
          method: "POST",
          headers: {
            host: `localhost:${port}`,
            "content-type": "application/json",
            ...(cookie ? { cookie } : {}),
          },
          body: JSON.stringify(body),
        }),
      ))!;
      return { status: res.status, body: await res.json(), setCookie: res.headers.get("set-cookie") ?? "" };
    };

    const adultPhone = "+12125550104";
    await req("friends", 5104, "/api/auth/otp/start", { phone: adultPhone });
    const adultAuth = await req("friends", 5104, "/api/auth/otp/verify", { phone: adultPhone, code: "246810" });
    const adultCookie = adultAuth.setCookie.split(";")[0]!;
    const adultJoin = await req(
      "friends",
      5104,
      "/api/join",
      {
        firstName: "Alice",
        birthdate: "1996-05-14",
        consent: { sms: true, wording: APPS.friends.consent.text },
        attribution: { utmSource: "ig", utmCampaign: "nyc_live", qrBatch: "COAST-001", landingPath: "/join" },
      },
      adultCookie,
    );
    expect(adultJoin.status).toBe(200);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      isAdultVerified: true,
      attribution: { utmSource: "ig", utmCampaign: "nyc_live", qrBatch: "COAST-001", qrCode: "COAST-001", landingPath: "/join" },
    });

    const kidPhone = "+12125550105";
    await req("friends", 5104, "/api/auth/otp/start", { phone: kidPhone });
    const kidAuth = await req("friends", 5104, "/api/auth/otp/verify", { phone: kidPhone, code: "246810" });
    const kidCookie = kidAuth.setCookie.split(";")[0]!;
    const kidJoin = await req(
      "friends",
      5104,
      "/api/join",
      {
        firstName: "Kid",
        birthdate: "2015-01-01",
        consent: { sms: true, wording: APPS.friends.consent.text },
        attribution: { utmSource: "ig", utmCampaign: "nyc_live" },
      },
      kidCookie,
    );
    expect(kidJoin.status).toBe(400);
    expect(kidJoin.body.error).toBe("under_age");
    expect(recorded).toHaveLength(1);
  });
});

describe.skipIf(!pgAvailable)("PgPeopleStore.deleteAll GDPR DEK crypto-shredding", () => {
  test("deleteAll deletes analytics.trajectory_deks and nulls person_id in analytics.trajectory_manifests and platform.signup_attribution", async () => {
    const url = await migratedDb("erasure_dek");
    pgUrls.push(url);
    const store = new PgPeopleStore(url);
    const sql = new SQL({ url, max: 1 });
    try {
      const env = { PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: "246810" };
      const api = createPublicApi({
        store,
        otp: otpProviderFromEnv(env),
        env,
        minStartMs: 0,
        minVerifyMs: 0,
        log: () => {},
      });

      const phone = "+12125550109";
      const startRes = (await api.fetch(
        new Request("http://localhost:5104/api/auth/otp/start", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json" },
          body: JSON.stringify({ phone }),
        }),
      ))!;
      expect(startRes.status).toBe(200);
      const verifyRes = (await api.fetch(
        new Request("http://localhost:5104/api/auth/otp/verify", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json" },
          body: JSON.stringify({ phone, code: "246810" }),
        }),
      ))!;
      const cookie = verifyRes.headers.get("set-cookie")!.split(";")[0]!;
      const joinRes = (await api.fetch(
        new Request("http://localhost:5104/api/join", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json", cookie },
          body: JSON.stringify({
            firstName: "ShredMe",
            birthdate: "1995-04-04",
            consent: { sms: true, wording: APPS.friends.consent.text },
          }),
        }),
      ))!;
      expect(joinRes.status).toBe(200);

      const person = await api.accounts.personFor(phone);
      expect(person).toBeDefined();
      const personId = person!.id;
      const membership = await store.getMembership(personId, "friends");
      expect(membership).toBeDefined();

      const traceId = `tr_${randomUUID()}`;
      await sql`insert into analytics.trajectory_deks (person_id, key_version, wrapped_dek)
        values (${personId}::uuid, 1, ${Buffer.from("wrapped-dek-secret")})`;
      await sql`insert into analytics.trajectory_manifests
          (trace_id, app_id, city, kind, entity_type, entity_id, person_id, status, model, span_count, input_tokens, output_tokens, cost_micros, duration_ms, flags, storage_driver, object_key, byte_offset, byte_length, started_at)
        values
          (${traceId}, 'friends', 'nyc', 'llm', 'member', ${membership!.memberId}, ${personId}::uuid, 'ok', 'gpt-6-luna', 1, 100, 50, 250, 400, '{}', 'local', 'friends/2026-11-29/chunk.ndjson.zst', 0, 512, now())`;
      await sql`insert into platform.signup_attribution (app_id, member_id, person_id, is_adult_verified, utm_source, utm_campaign, entry_surface)
        values ('friends', ${membership!.memberId}, ${personId}::uuid, true, 'ig', 'nyc_live', 'web')`;

      const delRes = (await api.fetch(
        new Request("http://localhost:5104/api/me/delete", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json", cookie },
          body: JSON.stringify({ scope: "all" }),
        }),
      ))!;
      expect(delRes.status).toBe(200);

      const deks = await sql`select * from analytics.trajectory_deks where person_id = ${personId}::uuid`;
      expect(deks).toHaveLength(0);

      const [manifest] = await sql<{ trace_id: string; person_id: string | null; input_tokens: number }[]>`
        select trace_id, person_id::text, input_tokens from analytics.trajectory_manifests where trace_id = ${traceId}`;
      expect(manifest).toEqual({ trace_id: traceId, person_id: null, input_tokens: 100 });

      const [attr] = await sql<{ member_id: string; person_id: string | null; utm_campaign: string | null }[]>`
        select member_id, person_id::text, utm_campaign from platform.signup_attribution where app_id = 'friends' and member_id = ${membership!.memberId}`;
      expect(attr).toEqual({ member_id: membership!.memberId, person_id: null, utm_campaign: "nyc_live" });
    } finally {
      await sql.close();
      await store.close();
    }
  }, 120_000);

  test("replayPrivacy deletes analytics.trajectory_deks and nulls person_id in restored target DB", async () => {
    const sourceUrl = await migratedDb("erasure_dek_src");
    const targetUrl = await migratedDb("erasure_dek_tgt");
    pgUrls.push(sourceUrl, targetUrl);
    const sourceSql = new SQL({ url: sourceUrl, max: 1 });
    const targetSql = new SQL({ url: targetUrl, max: 1 });
    try {
      const personId = randomUUID();
      const memberId = `mem_${randomUUID().slice(0, 8)}`;
      const traceId = `tr_${randomUUID()}`;
      const phoneHash = `hash_${randomUUID().slice(0, 12)}`;

      await targetSql`insert into platform.people (id, phone_hash) values (${personId}::uuid, ${phoneHash})`;
      await targetSql`insert into analytics.trajectory_deks (person_id, key_version, wrapped_dek)
        values (${personId}::uuid, 1, ${Buffer.from("restored-dek-secret")})`;
      await targetSql`insert into analytics.trajectory_manifests
          (trace_id, app_id, city, kind, entity_type, entity_id, person_id, status, model, span_count, input_tokens, output_tokens, cost_micros, duration_ms, flags, storage_driver, object_key, byte_offset, byte_length, started_at)
        values
          (${traceId}, 'friends', 'nyc', 'llm', 'member', ${memberId}, ${personId}::uuid, 'ok', 'gpt-6-luna', 1, 80, 40, 200, 300, '{}', 'local', 'friends/2026-11-29/chunk.ndjson.zst', 0, 256, now())`;
      await targetSql`insert into platform.signup_attribution (app_id, member_id, person_id, is_adult_verified, utm_source, utm_campaign, entry_surface)
        values ('friends', ${memberId}, ${personId}::uuid, true, 'qr', 'restore_check', 'web')`;

      await sourceSql`insert into platform.people (id, phone_hash, deleted_at) values (${personId}::uuid, null, now())`;
      await sourceSql`insert into platform.erasure_ledger (person_id, erased_at) values (${personId}::uuid, now())`;

      const res = await replayPrivacy({ sourceUrl, targetUrl, queuedAt: new Date("2026-11-29T12:00:00Z") });
      expect(res.erasures).toBe(1);

      const deks = await targetSql`select * from analytics.trajectory_deks where person_id = ${personId}::uuid`;
      expect(deks).toHaveLength(0);

      const [manifest] = await targetSql<{ trace_id: string; person_id: string | null }[]>`
        select trace_id, person_id::text from analytics.trajectory_manifests where trace_id = ${traceId}`;
      expect(manifest).toEqual({ trace_id: traceId, person_id: null });

      const [attr] = await targetSql<{ member_id: string; person_id: string | null }[]>`
        select member_id, person_id::text from platform.signup_attribution where app_id = 'friends' and member_id = ${memberId}`;
      expect(attr).toEqual({ member_id: memberId, person_id: null });
    } finally {
      await sourceSql.close();
      await targetSql.close();
    }
  }, 120_000);
});
