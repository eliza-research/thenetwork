import { describe, expect, test } from "vitest";
import {
  collectNetwork,
  createOps,
  evaluate,
  MemoryAlertStore,
  opsConfigFromEnv,
  sendOutcomes,
  type NetworkProbe,
} from "./ops.ts";

describe("ops hardening", () => {
  test("opsConfigFromEnv rejects non-HTTP(S) webhook and heartbeat URLs even when not deployed", () => {
    for (const badUrl of ["file:///etc/passwd", "javascript:alert(1)", "ftp://example.test/hook"]) {
      expect(() =>
        opsConfigFromEnv({ ALERT_WEBHOOK_URL: badUrl }, { env: "dev", build: "test", deployed: false }),
      ).toThrow(/http or https/i);
      expect(() =>
        opsConfigFromEnv({ OPS_HEARTBEAT_URL: badUrl }, { env: "dev", build: "test", deployed: false }),
      ).toThrow(/http or https/i);
    }
    const ok = opsConfigFromEnv(
      { ALERT_WEBHOOK_URL: "http://127.0.0.1:9000/hook", OPS_HEARTBEAT_URL: "http://127.0.0.1:9000/hb" },
      { env: "dev", build: "test", deployed: false },
    );
    expect(ok.webhookUrl).toBe("http://127.0.0.1:9000/hook");
    expect(ok.heartbeatUrl).toBe("http://127.0.0.1:9000/hb");
  });

  test("sendOutcomes ignores non-finite and non-positive counts so send_failures alerts stay intact", () => {
    const out = sendOutcomes({
      sent: 10,
      failed: 6,
      parked_error: Number.NaN,
      undeliverable: -3,
      refused: Number.POSITIVE_INFINITY,
    });
    expect(out).toEqual({ attempted: 16, failed: 6, refused: 0, dryRun: 0, smsFallback: 0 });
  });

  test("collectNetwork turns non-finite biasLastAt into null and evaluate handles non-finite line_safety since without throwing", async () => {
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const probe: NetworkProbe = {
      id: "love:nyc",
      app: "love",
      health: async () => ({
        lastTick: { stored: now - 10_000, savedAt: now - 10_000 },
        backlog: { review: 0, reviewOverdue: 0, deferred: 0, outboundWaiting: 0 },
      }),
      since: async () => ({
        statuses: {},
        events: [],
        reports: [],
        sms: { today: 0, yesterday: 0 },
        biasLastAt: Number.NaN,
      }),
    };
    const net = await collectNetwork(probe, now);
    expect(net.biasReportAgoMs).toBeNull();

    const cfg = opsConfigFromEnv({}, { env: "dev", build: "test", deployed: false });
    const alerts = evaluate(
      {
        uptimeMs: 10 * 24 * 60 * 60 * 1000,
        networks: [net],
        line: { restricted: [{ action: "throttle", since: Number.NaN }], leakReview: {} },
        cost: { day: "2026-12-21", totalUsd: 0, byApp: {}, budgets: [] },
      },
      cfg,
    );
    expect(alerts.some(a => a.key === "bias_late:love:nyc")).toBe(true);
    const lineAlert = alerts.find(a => a.key === "line_safety");
    expect(lineAlert?.text).toContain("unknown time");
  });

  test("createOps.tick skips SMS fallback accrual for an app when any of its city probes errored", async () => {
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const accrued: Array<{ day: string; fallbacks: Partial<Record<string, number>> }> = [];
    const okLove: NetworkProbe = {
      id: "love:nyc",
      app: "love",
      health: async () => ({
        lastTick: { stored: now, savedAt: now },
        backlog: { review: 0, reviewOverdue: 0, deferred: 0, outboundWaiting: 0 },
      }),
      since: async () => ({ statuses: {}, events: [], reports: [], sms: { today: 7, yesterday: 3 } }),
    };
    const brokenLove: NetworkProbe = {
      id: "love:sf",
      app: "love",
      health: async () => { throw new Error("db timeout"); },
      since: async () => ({ statuses: {}, events: [], reports: [], sms: { today: 0, yesterday: 0 } }),
    };
    const okCareer: NetworkProbe = {
      id: "career:nyc",
      app: "career",
      health: async () => ({
        lastTick: { stored: now, savedAt: now },
        backlog: { review: 0, reviewOverdue: 0, deferred: 0, outboundWaiting: 0 },
      }),
      since: async () => ({ statuses: {}, events: [], reports: [], sms: { today: 4, yesterday: 2 } }),
    };
    const ops = createOps({
      config: opsConfigFromEnv({}, { env: "dev", build: "test", deployed: false }),
      probes: () => [okLove, brokenLove, okCareer],
      cost: {
        accrue: async (day, fallbacks) => {
          accrued.push({ day, fallbacks });
          return [];
        },
        totals: async () => ({}),
      },
      store: new MemoryAlertStore(),
      now: () => now,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await ops.tick();
    expect(accrued).toHaveLength(2);
    expect(accrued[0]!.fallbacks).toEqual({ career: 4 });
    expect(accrued[1]!.fallbacks).toEqual({ career: 2 });
  });
});
