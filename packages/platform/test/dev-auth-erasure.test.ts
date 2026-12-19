import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { createPublicApi } from "../src/api.ts";
import { APPS, type AppId } from "../src/apps.ts";
import { bootConfigProblems } from "../src/env.ts";
import { DevConsoleProvider, devOtpCodeFromEnv, otpProviderFromEnv } from "../src/otp.ts";
import { MemoryPeopleStore } from "../src/store.ts";
import { CloudflareTurnstile, DevTurnstileBypass, devTurnstileBypassFromEnv, turnstileFromEnv } from "../src/turnstile.ts";
import { resolveDevClientIp, serveSite } from "../../../apps/site/dev.ts";
import { site } from "../../../apps/site/sites.ts";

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
    expect(ok.setCookie).toMatch(/^sid_friendship=/);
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

  test("CloudflareTurnstile enforces res.ok and expectedAction when provided", async () => {
    const httpErr = new CloudflareTurnstile("sec", async () => new Response(JSON.stringify({ success: true, hostname: "ntwrk.party", action: "otp_start" }), { status: 500 }));
    expect(await httpErr.verify("tok", "1.2.3.4", ["ntwrk.party"], "otp_start")).toBe(false);

    const wrongAction = new CloudflareTurnstile("sec", async () => new Response(JSON.stringify({ success: true, hostname: "ntwrk.party", action: "other_action" }), { status: 200 }));
    expect(await wrongAction.verify("tok", "1.2.3.4", ["ntwrk.party"], "otp_start")).toBe(false);

    const missingAction = new CloudflareTurnstile("sec", async () => new Response(JSON.stringify({ success: true, hostname: "ntwrk.party" }), { status: 200 }));
    expect(await missingAction.verify("tok", "1.2.3.4", ["ntwrk.party"], "otp_start")).toBe(false);
    expect(await missingAction.verify("tok", "1.2.3.4", ["ntwrk.party"])).toBe(true);

    const good = new CloudflareTurnstile("sec", async () => new Response(JSON.stringify({ success: true, hostname: "ntwrk.party", action: "otp_start" }), { status: 200 }));
    expect(await good.verify("tok", "1.2.3.4", ["ntwrk.party"], "otp_start")).toBe(true);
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

  test("serveSite routes /_t (204) and /r/* (302) through apps/site/deploy/router.ts and forwards to dev telemetry sink", async () => {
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
    const devSite = await serveSite(site("love"), {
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
      expect(received[0]).toMatchObject({ event: "site_visit", app: "love", utmCampaign: "nyc_live" });
      expect(received[1]).toMatchObject({ event: "qr_scan", app: "love", qrBatch: "COAST-SOHO-001" });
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

    const req = async (_app: AppId, port: number, path: string, body: unknown, cookie?: string) => {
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
      return { status: res.status, body: (await res.json()) as Record<string, unknown>, setCookie: res.headers.get("set-cookie") ?? "" };
    };

    const adultPhone = "+12125550104";
    await req("friendship", 5104, "/api/auth/otp/start", { phone: adultPhone });
    const adultAuth = await req("friendship", 5104, "/api/auth/otp/verify", { phone: adultPhone, code: "246810" });
    const adultCookie = adultAuth.setCookie.split(";")[0]!;
    const adultJoin = await req(
      "friendship",
      5104,
      "/api/join",
      {
        firstName: "Alice",
        birthdate: "1996-05-14",
        consent: { sms: true, wording: APPS.friendship.consent.text },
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
    await req("friendship", 5104, "/api/auth/otp/start", { phone: kidPhone });
    const kidAuth = await req("friendship", 5104, "/api/auth/otp/verify", { phone: kidPhone, code: "246810" });
    const kidCookie = kidAuth.setCookie.split(";")[0]!;
    const kidJoin = await req(
      "friendship",
      5104,
      "/api/join",
      {
        firstName: "Kid",
        birthdate: "2015-01-01",
        consent: { sms: true, wording: APPS.friendship.consent.text },
        attribution: { utmSource: "ig", utmCampaign: "nyc_live" },
      },
      kidCookie,
    );
    expect(kidJoin.status).toBe(400);
    expect(kidJoin.body.error).toBe("under_age");
    expect(recorded).toHaveLength(1);
  });
});
