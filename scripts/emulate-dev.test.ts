import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { TwinExternalLeakError } from "../packages/mock-services/src/index.ts";
import { pgAvailable } from "../packages/platform/test/pg.ts";
import { parseEmulateDevCliArgs } from "./emulate-dev.ts";
import {
  assertLocalDevPostgresUrl,
  bootEmulateStack,
  EMULATE_DEFAULT_PORTS,
  EMULATE_DEFAULT_TICK_MS,
  EMULATE_DEFAULT_TIME_SCALE,
  parseEmulatePort,
  resolveAllowedDevPgPort,
} from "./lib/emulate-stack.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("scripts/emulate-dev.test.ts needs Postgres (REQUIRE_PG=1)");
}

describe("emulate:dev loopback Postgres guard & unified port defaults", () => {
  test("accepts loopback URLs on OBSERVATORY_PG_PORT / DEV_PG_PORT and rejects remote, wrong-port, or override URLs", () => {
    const defaultPort = resolveAllowedDevPgPort({});
    expect(assertLocalDevPostgresUrl(`postgres://dev@localhost:${defaultPort}/network`, {}).port).toBe(String(defaultPort));
    expect(assertLocalDevPostgresUrl(`postgresql://dev@127.0.0.1:${defaultPort}/emulate_dev`, {}).hostname).toBe("127.0.0.1");

    // Custom isolated PG port (e.g. OBSERVATORY_PG_PORT=54341)
    const customEnv = { OBSERVATORY_PG_PORT: "54341" };
    expect(resolveAllowedDevPgPort(customEnv)).toBe(54341);
    expect(assertLocalDevPostgresUrl("postgres://dev@127.0.0.1:54341/emulate_dev", customEnv).port).toBe("54341");
    expect(assertLocalDevPostgresUrl("postgres://dev@localhost:54341/network", customEnv).hostname).toBe("localhost");

    // Must reject wrong port when custom port is configured
    expect(() => assertLocalDevPostgresUrl("postgres://dev@localhost:54339/network", customEnv)).toThrow(/port 54341/i);
    // Must reject default port / omitted port
    expect(() => assertLocalDevPostgresUrl("postgres://dev@localhost/network", customEnv)).toThrow(/port 54341/i);
    expect(() => assertLocalDevPostgresUrl("postgres://dev@127.0.0.1:5432/prod", customEnv)).toThrow(/port 54341/i);

    // Must fail closed on remote/prod hostnames even with matching port
    expect(() =>
      assertLocalDevPostgresUrl("postgres://user:secret@prod.db.internal:54341/network", customEnv),
    ).toThrow(/loopback/i);
    expect(() =>
      assertLocalDevPostgresUrl("postgres://user:secret@10.0.0.8:54341/network", customEnv),
    ).toThrow(/loopback/i);

    // Must redact credentials from error messages
    let errMsg = "";
    try {
      assertLocalDevPostgresUrl("postgres://admin:super_secret_pw@prod.rds.amazonaws.com:54341/network", customEnv);
    } catch (err) {
      errMsg = (err as Error).message;
    }
    expect(errMsg).not.toContain("super_secret_pw");

    // Must fail closed on libpq host/hostaddr/service/passfile override query params
    expect(() =>
      assertLocalDevPostgresUrl("postgres://dev@127.0.0.1:54341/network?host=prod.db.internal", customEnv),
    ).toThrow(/override/i);
    expect(() =>
      assertLocalDevPostgresUrl("postgres://dev@127.0.0.1:54341/network?HOSTADDR=203.0.113.10", customEnv),
    ).toThrow(/override/i);

    // Must fail closed on non-postgres protocol, bad DB name, and invalid port env
    expect(() => assertLocalDevPostgresUrl("http://127.0.0.1:54341/network", customEnv)).toThrow(/postgres:\/\//i);
    expect(() => assertLocalDevPostgresUrl("postgres://dev@127.0.0.1:54341/bad-db!", customEnv)).toThrow(/Invalid database name/i);
    expect(() => resolveAllowedDevPgPort({ OBSERVATORY_PG_PORT: "99999" })).toThrow(/Invalid OBSERVATORY_PG_PORT/i);
  });

  test("unifies CLI defaults with EMULATE_DEFAULT_PORTS and parses --no-world, --tick-ms, --time-scale", () => {
    expect(EMULATE_DEFAULT_PORTS).toEqual({
      mock: 4999,
      api: 8790,
      staff: 4848,
      observatory: 4747,
    });

    const defaults = parseEmulateDevCliArgs([], {});
    expect(defaults).toEqual({
      smoke: false,
      seed: 1,
      mockPort: 4999,
      apiPort: 8790,
      staffPort: 4848,
      observatoryPort: 4747,
      noSites: false,
      noObservatory: false,
      noWorld: false,
      verbose: false,
      tickMs: EMULATE_DEFAULT_TICK_MS,
      timeScale: EMULATE_DEFAULT_TIME_SCALE,
      help: false,
    });

    // Empty env values (like `.env.example` blanks) must fall back to EMULATE_DEFAULT_PORTS, never port 0
    const withEmptyEnv = parseEmulateDevCliArgs([], {
      MOCK_SERVICES_PORT: "",
      OBSERVATORY_PORT: "   ",
      PLATFORM_API_PORT: "",
    });
    expect(withEmptyEnv.mockPort).toBe(4999);
    expect(withEmptyEnv.observatoryPort).toBe(4747);
    expect(withEmptyEnv.apiPort).toBe(8790);
    expect(parseEmulatePort("", 4999)).toBe(4999);

    // Leading `--` (from `pnpm run emulate:dev -- ...`) plus interactive flags
    const custom = parseEmulateDevCliArgs(
      ["--", "--no-world", "--tick-ms", "250", "--time-scale", "120", "--seed", "9", "--mock-port", "5999"],
      {},
    );
    expect(custom.noWorld).toBe(true);
    expect(custom.tickMs).toBe(250);
    expect(custom.timeScale).toBe(120);
    expect(custom.seed).toBe(9);
    expect(custom.mockPort).toBe(5999);
  });
});

describe("bootEmulateStack with the loopback seed route", () => {
  // Exercise the boot entry point, not just the helper: restoring the
  // original unchecked fetch inside bootEmulateStack (helper kept) must
  // fail here, because boot would sail past a seed 500 into database setup.
  test.each([400, 500, 503, 200, 299])(
    "seed HTTP %i determines whether boot gets as far as database setup",
    async (status) => {
      const { serveHttp } = await import("../packages/core/src/runtime/http.ts");
      const fetchBefore = globalThis.fetch;
      const seedPath = "/_mock/seed";
      globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname !== seedPath) return fetchBefore(input, init);
        const fixture =
          status === 200
            ? undefined
            : await serveHttp({
                hostname: url.hostname,
                port: 0,
                fetch: () => new Response(null, { status }),
              });
        try {
          const response = await fetchBefore(fixture ? new URL(seedPath, fixture.url) : input, init);
          expect(response.status).toBe(status);
          return response;
        } finally {
          await fixture?.stop(true);
        }
      };
      try {
        const boot = bootEmulateStack({
          ephemeral: true,
          withSites: false,
          withObservatory: false,
          withLivingWorld: false,
          cities: ["nyc"],
          dbUrl: "file:",
        });
        const expected =
          status < 300 ? /postgres:\/\//i : `MockServices /_mock/seed failed (${status})`;
        await expect(boot).rejects.toThrow(expected);
      } finally {
        globalThis.fetch = fetchBefore;
      }
    },
  );
});

describe.skipIf(!pgAvailable)("bootEmulateStack interactive polish (live ticks, autonomous matchmaker, engineJudge)", () => {
  test("boots with Living World ON, live ticks advancing, autonomous matchmaker + engineJudge wired, all surfaces 200, zero egress, and clean shutdown", async () => {
    const fetchBefore = globalThis.fetch;
    const stack = await bootEmulateStack({
      ephemeral: true,
      seed: 13,
      dbPrefix: "emulate_dev_polish_live",
      reuseBuiltSites: true,
      withSites: true,
      withObservatory: true,
      startTicks: true,
      tickMs: 120,
      timeScale: 60,
    });

    try {
      expect(stack.livingWorldEnabled).toBe(true);
      expect(stack.tickMs).toBe(120);
      expect(stack.timeScale).toBe(60);
      expect(stack.env.MOCK_TWILIO_VERIFY_TTL_MS).toBe(String(10 * 60_000 * 60));

      // 1. Living World enabled and advancing via background worldTimer
      const statusBefore = (await fetch(`${stack.mockUrl}/_mock/world/status`).then((r) => r.json())) as {
        ok: boolean;
        enabled: boolean;
        totalPeople: number;
        nowMs: number;
      };
      expect(statusBefore.ok).toBe(true);
      expect(statusBefore.enabled).toBe(true);
      expect(statusBefore.totalPeople).toBeGreaterThanOrEqual(100);

      await delay(380);
      const statusAfter = (await fetch(`${stack.mockUrl}/_mock/world/status`).then((r) => r.json())) as {
        ok: boolean;
        enabled: boolean;
        nowMs: number;
      };
      expect(statusAfter.ok).toBe(true);
      expect(statusAfter.nowMs).toBeGreaterThanOrEqual(statusBefore.nowMs + 120 * 60);

      // 2. Autonomous single-player matchmaker & real 3-pass engineJudge are wired
      expect(stack.env.NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS).toBe("1");
      expect(stack.svc.externalMatchmaker.isEnabled()).toBe(true);
      const mmTick = await stack.svc.runExternalMatchmakerTick();
      expect(mmTick.enabled).toBe(true);

      expect(stack.svc.runtimes.size).toBeGreaterThanOrEqual(4);
      for (const rt of stack.svc.runtimes.values()) {
        const netOpts = (rt.net as unknown as { opts?: { engineLLM?: unknown } }).opts;
        expect(netOpts?.engineLLM, `runtime ${rt.id} missing injected engineLLM`).toBeDefined();
      }

      // 3. Strict zero-egress firewall rejects unmapped external hosts
      await expect(fetch("https://unmapped-emulate-polish.invalid/probe")).rejects.toBeInstanceOf(
        TwinExternalLeakError,
      );

      // 4. All 4 sites (/, /SKILL.md, /api/app) + API + Observatory return 200
      const [apiHealth, obsState] = await Promise.all([
        fetch(`${stack.apiUrl}/healthz`),
        fetch(`${stack.observatoryUrl}/api/state`, {
          headers: { authorization: `Bearer ${stack.tokens.observatory}` },
        }),
      ]);
      expect(apiHealth.status).toBe(200);
      expect(obsState.status).toBe(200);

      for (const appId of ["ntwrk", "slop", "peon", "friends"] as const) {
        const site = stack.sites[appId];
        expect(site, `missing site ${appId}`).toBeDefined();
        const [rootRes, skillRes, appRes] = await Promise.all([
          fetch(`${site!.origin}/`),
          fetch(`${site!.origin}/SKILL.md`),
          fetch(`${site!.origin}/api/app`),
        ]);
        expect(rootRes.status, `${appId} /`).toBe(200);
        expect(skillRes.status, `${appId} /SKILL.md`).toBe(200);
        expect(appRes.status, `${appId} /api/app`).toBe(200);
      }
    } finally {
      await stack.stop();
    }

    // 5. Clean shutdown: fetch restored, listeners closed
    expect(globalThis.fetch).toBe(fetchBefore);
    await expect(fetch(`${stack.mockUrl}/_mock/health`)).rejects.toThrow();
    await expect(fetch(`${stack.apiUrl}/healthz`)).rejects.toThrow();
  });

  test("honors --no-world opt-out (withLivingWorld: false) and shuts down cleanly", async () => {
    const stack = await bootEmulateStack({
      ephemeral: true,
      seed: 14,
      dbPrefix: "emulate_dev_polish_noworld",
      withSites: false,
      withObservatory: false,
      withLivingWorld: false,
      startTicks: true,
      tickMs: 120,
      timeScale: 60,
    });
    try {
      expect(stack.livingWorldEnabled).toBe(false);
      expect(stack.env.MOCK_TWILIO_VERIFY_TTL_MS).toBe(String(10 * 60_000));
      const status = (await fetch(`${stack.mockUrl}/_mock/world/status`).then((r) => r.json())) as {
        ok: boolean;
        enabled: boolean;
      };
      expect(status.ok).toBe(true);
      expect(status.enabled).toBe(false);
    } finally {
      await stack.stop();
    }
    await expect(fetch(`${stack.mockUrl}/_mock/health`)).rejects.toThrow();
  });
});
