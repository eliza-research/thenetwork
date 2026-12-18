import { describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { scopeAnalyticsSqlToApp, validateReadOnlyAnalyticsSql } from "../src/analytics.ts";
import { createServer } from "../src/server.ts";
import { RealSource } from "../src/sources/real.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";

describe("Observatory RealSource & createServer SimClock injection", () => {
  test("scopeAnalyticsSqlToApp aligns with migration 0124 shared/all visibility", () => {
    const q1 = validateReadOnlyAnalyticsSql("SELECT count(*) FROM analytics.trajectory_manifests");
    expect(q1.ok).toBe(true);
    if (q1.ok) {
      const scoped = scopeAnalyticsSqlToApp(q1.sql, "friendship");
      expect(scoped).toContain("app_id IN ('friendship', 'shared')");
    }
    const q2 = validateReadOnlyAnalyticsSql("SELECT count(*) FROM analytics.outreach_hourly");
    expect(q2.ok).toBe(true);
    if (q2.ok) {
      const scoped = scopeAnalyticsSqlToApp(q2.sql, "love");
      expect(scoped).toContain("app_id IN ('love', 'all')");
    }
  });

  test("createServer uses injected SimClock for audit timestamps and WS ticket expiry", async () => {
    const startMs = Date.UTC(2026, 9, 10, 14, 0, 0);
    const clock = new SimClock(startMs);
    const auditEntries: Array<{ at: number; action: string }> = [];
    const srv = await createServer({
      port: 0,
      mode: "game",
      clock,
      token: "simclock-test-token-12345678901234567890",
      peopleUrl: false,
      staffRolesUrl: false,
      audit: {
        kind: "file",
        write: async (entry) => { auditEntries.push({ at: entry.at, action: entry.action }); },
        list: async () => [],
        close: async () => {},
      },
    });
    try {
      const res = await fetch(`${srv.url}/api/ws-ticket`, {
        method: "POST",
        headers: { authorization: "Bearer simclock-test-token-12345678901234567890" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ticket?: string };
      expect(body.ticket).toBeTruthy();
      expect(auditEntries.every(e => e.at === startMs)).toBe(true);
    } finally {
      await srv.stop();
    }
  });
  test("tracks injected SimClock instead of wall clock without database", () => {
    const startMs = Date.UTC(2026, 9, 10, 14, 0, 0);
    const clock = new SimClock(startMs);
    const src = new RealSource({ clock, app: "ntwrk", service: false });
    expect(src.state().clock.now).toBe(startMs);
    expect(src.state().clock.start).toBe(startMs);
    expect(src.state().clock.day).toBe(1);

    clock.advance(2 * DAY + 3 * HOUR);
    const next = src.state();
    expect(next.clock.now).toBe(startMs + 2 * DAY + 3 * HOUR);
    expect(next.clock.day).toBe(3);
  });

  test("createServer uses injected SimClock for reveals, audit timestamps, and WS tickets", async ({ onTestFinished }) => {
    const startMs = Date.UTC(2026, 10, 5, 12, 0, 0);
    const clock = new SimClock(startMs);
    const audits: { at: number; action: string }[] = [];
    const token = "simclock-test-admin-token-0123456789abcdef";
    const srv = await createServer({
      port: 0,
      mode: "real",
      clock,
      token,
      real: { service: false, url: undefined },
      peopleUrl: false,
      staffRolesUrl: false,
      audit: {
        kind: "file",
        write: async (e) => { audits.push({ at: e.at, action: e.action }); },
        list: async () => [],
        close: async () => {},
      },
    });
    onTestFinished(() => srv.stop());
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    const revealRes = await fetch(`${srv.url}/api/reveal`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ memberId: "m-clock-1", reason: "audit clock check", minutes: 5 }),
    });
    expect(revealRes.status).toBe(404);
    expect(audits.some((a) => a.action === "reveal" && a.at === startMs)).toBe(true);

    clock.advance(2 * MINUTE);
    const revealRes2 = await fetch(`${srv.url}/api/reveal`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ memberId: "m-clock-2", reason: "audit clock check two", minutes: 5 }),
    });
    expect(revealRes2.status).toBe(404);
    expect(audits.some((a) => a.action === "reveal" && a.at === startMs + 2 * MINUTE)).toBe(true);

    const ticketRes = await fetch(`${srv.url}/api/ws-ticket`, { method: "POST", headers: authHeaders });
    expect(ticketRes.status).toBe(200);
    const ticketBody = await ticketRes.json() as { ticket: string };
    expect(typeof ticketBody.ticket).toBe("string");

    clock.advance(31_000);
    const expiredWsRes = await fetch(`${srv.url}/ws?ticket=${encodeURIComponent(ticketBody.ticket)}`);
    expect(expiredWsRes.status).toBe(401);

    clock.advance(6 * MINUTE);
    const costRes = await fetch(`${srv.url}/api/ops/cost?days=7`, { headers: { authorization: `Bearer ${token}` } });
    expect([200, 503]).toContain(costRes.status);
  });

  test.skipIf(!pgAvailable)("loads Postgres state at simulated time when initialized with SimClock", async ({ onTestFinished }) => {
    const url = await migratedDb("obs_real_simclock");
    onTestFinished(() => dropDb(url));
    const startMs = Date.UTC(2026, 9, 10, 14, 0, 0);
    const clock = new SimClock(startMs);
    const src = new RealSource({ url, app: "ntwrk", clock, service: false, pollMs: 60_000, pushMs: 60_000 });
    onTestFinished(() => src.dispose());
    await src.init();
    expect(src.state().clock.now).toBe(startMs);
    clock.advance(5 * DAY);
    expect(src.state().clock.now).toBe(startMs + 5 * DAY);
    expect(src.state().clock.day).toBe(6);
  }, 60_000);
});
