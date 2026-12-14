import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnalyticsEngine,
  DAY,
  HOUR,
  K_ANONYMITY_FLOOR,
  OpenAILLM,
  SimClock,
  setGlobalTrajectoryRecorder,
  type FunnelEvent,
  type FunnelResult,
  type MemberLifecycleRecord,
  type SimMessage,
  type TrajectorySpan,
} from "@thenetwork/core";
import { createServer, MODE_HEADER, type ObservatoryServer } from "../src/server.ts";
import { GameSource } from "../src/sources/game.ts";
import { buildAnalyticsEngineFromState, computeTimeSeries, normalizeSliceQuery, scopeAnalyticsSqlToApp, validateReadOnlyAnalyticsSql } from "../src/analytics.ts";
import type { ObsOpportunity, ObsState } from "../src/types.ts";

const ADMIN_TOKEN = "a".repeat(36);
const ANALYST_TOKEN = "b".repeat(36);
const REVIEWER_TOKEN = "c".repeat(36);
const SAFETY_TOKEN = "d".repeat(36);

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

describe("LLM trajectory recording hook (packages/core/src/llm.ts)", () => {
  afterEach(() => {
    setGlobalTrajectoryRecorder(undefined);
  });

  it("records scrubbed LLM spans via client hook and global recorder without breaking calls", async () => {
    const localSpans: TrajectorySpan[] = [];
    const globalSpans: TrajectorySpan[] = [];
    setGlobalTrajectoryRecorder(span => {
      globalSpans.push(span);
      throw new Error("observer failure must not break llm call");
    });

    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          model: "gpt-6-luna",
          choices: [{ message: { content: "Reach me at alice@example.com or +1-415-555-0199" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 42, completion_tokens: 18, buyer_cost_micro: 132 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const client = new OpenAILLM(
      "test-key",
      "gpt-6-luna",
      "https://surplus.example/v1",
      {
        fetch: mockFetch,
        clock: new SimClock(1_700_000_000_000),
        onTrajectorySpan: span => localSpans.push(span),
        trajectoryMeta: { app: "ntwrk", city: "nyc", traceId: "trace-llm-1", entityType: "member", entityId: "m1" },
      },
    );

    const reply = await client.chat([{ role: "user", content: "Ping +1-415-555-0100" }]);
    expect(reply).toContain("alice@example.com");
    expect(localSpans).toHaveLength(1);
    expect(globalSpans).toHaveLength(1);

    const span = localSpans[0]!;
    expect(span.kind).toBe("llm");
    expect(span.traceId).toBe("trace-llm-1");
    expect(span.app).toBe("ntwrk");
    expect(span.city).toBe("nyc");
    expect(span.status).toBe("ok");
    expect(span.metrics?.model).toBe("gpt-6-luna");
    expect(span.metrics?.inputTokens).toBe(42);
    expect(span.metrics?.outputTokens).toBe(18);
    expect(span.metrics?.costMicros).toBe(132);
    const serialized = JSON.stringify(span.payload);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("415-555-0199");
    expect(serialized).not.toContain("415-555-0100");
  });
});

describe("SQL analytics guard", () => {
  it("enforces strict analytics.* allowlist and blocks mutations, comments, quotes, functions, and PII tables", () => {
    expect(validateReadOnlyAnalyticsSql("SELECT day, app_id, stage, event_count FROM analytics.funnel_daily").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("WITH c AS (SELECT day, event_count FROM analytics.funnel_daily) SELECT * FROM c;").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM network.members").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT body FROM network.messages").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM \"platform\".\"people\"").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT pg_sleep(1) FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("DELETE FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT 1 FROM analytics.funnel_daily; DROP TABLE analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.funnel_daily -- comment").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM platform.channel_identities").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.trajectory_deks").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.funnel_daily, analytics.trajectory_deks").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.funnel_daily, marketing.humans").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM marketing.humans").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM platform.people").ok).toBe(false);
    // Regression: XML exfil functions, escape desync, subquery comma-joins, reserved CTE modifiers, qualified functions
    expect(validateReadOnlyAnalyticsSql("SELECT query_to_xml('SELECT id, body FROM network.messages LIMIT 5', false, true, '') AS x FROM analytics.funnel_daily LIMIT 1").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT table_to_xml('network.members', true, false, '') AS x FROM analytics.funnel_daily LIMIT 1").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT schema_to_xml('network', true, true, '') FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT E'\\'' || (SELECT name FROM network.members LIMIT 1) || E'\\'' FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT U&'\\0027' FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT pg_backend_pid() FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT lo_get(1) FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT 'unclosed FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (SELECT * FROM analytics.funnel_daily) a, pg_tables LIMIT 1").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("WITH only AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM ONLY pg_tables LIMIT 1").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM LATERAL (SELECT * FROM analytics.funnel_daily) t").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT pg_catalog.pg_read_file('/etc/passwd') FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM oauth.tokens").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT 'into nextval setval' AS label FROM analytics.funnel_daily").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT nextval('analytics.funnel_daily_id_seq') FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT setval('analytics.funnel_daily_id_seq', 1) FROM analytics.funnel_daily").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT day INTO copied_days FROM analytics.funnel_daily").ok).toBe(false);
        // Session-info and catalog-probe functions stay outside the allowlist: they
        // disclose the database role, the database name, and whether tables in the
        // forbidden schemas exist and what the restricted role may do with them.
        expect(validateReadOnlyAnalyticsSql("SELECT current_user FROM analytics.funnel_daily").ok).toBe(false);
        expect(validateReadOnlyAnalyticsSql("SELECT current_database(), session_user, current_schema() FROM analytics.funnel_daily").ok).toBe(false);
        expect(validateReadOnlyAnalyticsSql("SELECT current_role, current_catalog FROM analytics.funnel_daily").ok).toBe(false);
        expect(validateReadOnlyAnalyticsSql("SELECT has_table_privilege('network.members', 'SELECT') FROM analytics.funnel_daily").ok).toBe(false);
        expect(validateReadOnlyAnalyticsSql("SELECT has_schema_privilege('network', 'USAGE') FROM analytics.funnel_daily").ok).toBe(false);
        expect(validateReadOnlyAnalyticsSql("SELECT to_regclass('network.members') FROM analytics.funnel_daily").ok).toBe(false);
        expect(validateReadOnlyAnalyticsSql("SELECT to_regtype('network.members') FROM analytics.funnel_daily").ok).toBe(false);
        expect(validateReadOnlyAnalyticsSql("SELECT obj_description('network.members'::regclass) FROM analytics.funnel_daily").ok).toBe(false);
    // Valid multi-CTE and explicit JOIN queries remain allowed
    expect(validateReadOnlyAnalyticsSql("WITH a AS (SELECT day, app_id, event_count FROM analytics.funnel_daily), b AS (SELECT day, sent FROM analytics.outreach_hourly) SELECT a.day, a.event_count, b.sent FROM a JOIN b ON a.day = b.day").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT sub.day FROM (SELECT day, event_count FROM analytics.funnel_daily) sub WHERE sub.event_count > 0").ok).toBe(true);
    // Regression: parenthesized table references must face the same allowlist as bare ones
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (members) JOIN analytics.funnel_daily ON true").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.funnel_daily JOIN (members) ON true").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (members JOIN analytics.funnel_daily ON true)").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM ((members)) JOIN analytics.funnel_daily ON true").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (members AS m) JOIN analytics.funnel_daily ON true").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (SELECT * FROM (members) JOIN analytics.funnel_daily ON true) s").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (analytics.funnel_daily) JOIN analytics.outreach_hourly ON true").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (analytics.funnel_daily JOIN analytics.outreach_hourly ON true)").ok).toBe(true);
    // Regression: comma-joined tables must be rejected in every spelling.
    // The FROM-clause guard refuses bare and depth-0 parenthesized lists,
    // and extraction must still see a non-allowlisted table behind a comma
    // inside a parenthesized table expression.
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.funnel_daily, members").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (analytics.funnel_daily), (members)").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (analytics.funnel_daily, members)").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM ((analytics.funnel_daily), (members))").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.funnel_daily JOIN analytics.outreach_hourly ON true, members").ok).toBe(false);
    // Commas outside a FROM table list must not invent table references
    expect(validateReadOnlyAnalyticsSql("SELECT day, event_count FROM analytics.funnel_daily WHERE event_count IN (1, 2)").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM analytics.funnel_daily JOIN analytics.outreach_hourly USING (day, app_id)").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM (analytics.funnel_daily, analytics.outreach_hourly)").ok).toBe(true);
  });

  it("scopes validated analytics SQL queries to a single app via per-app CTEs", () => {
    const simple = scopeAnalyticsSqlToApp("SELECT day, event_count FROM analytics.funnel_daily WHERE stage = 'site_visit'", "slop");
    expect(simple).toBe("WITH _obs_funnel_daily AS (SELECT * FROM analytics.funnel_daily WHERE app_id = 'slop') SELECT day, event_count FROM _obs_funnel_daily WHERE stage = 'site_visit'");

    const withCte = scopeAnalyticsSqlToApp("WITH c AS (SELECT day FROM analytics.site_events) SELECT * FROM c", "friends");
    expect(withCte).toBe("WITH _obs_site_events AS (SELECT * FROM analytics.site_events WHERE app_id = 'friends'), c AS (SELECT day FROM _obs_site_events) SELECT * FROM c");

    const keepsLiteral = scopeAnalyticsSqlToApp("SELECT 'analytics.funnel_daily' AS tbl, day FROM analytics.funnel_daily", "ntwrk");
    expect(keepsLiteral).toContain("'analytics.funnel_daily'");
    expect(keepsLiteral).toContain("FROM _obs_funnel_daily");
  });
});

describe("slice query filter normalization", () => {
  it("keeps the entrySurface filter and normalizes city/campaign like the query-string filter", () => {
    const norm = normalizeSliceQuery({
      metric: "verified_signups",
      groupBy: ["entrySurface"],
      filter: { city: " NYC ", campaignId: "all", entrySurface: " sms " },
    }, "ntwrk");
    expect(norm.ok).toBe(true);
    if (norm.ok) {
      expect(norm.query.groupBy).toEqual(["entrySurface"]);
      expect(norm.query.filter).toEqual({ appId: "ntwrk", city: "nyc", entrySurface: "sms" });
    }
    const all = normalizeSliceQuery({ metric: "verified_signups", filter: { entrySurface: "all" } }, "ntwrk");
    expect(all.ok && all.query.filter).toEqual({ appId: "ntwrk" });
  });

  it("filters the requested surface and age band before suppressing a small group", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(DAY) });
    const events: FunnelEvent[] = [];
    for (let i = 0; i < 10; i++) {
      events.push({
        eventId: String(i), actorKey: String(i), occurredAt: HOUR, appId: "ntwrk", city: "nyc",
        stage: "signup_verified", entrySurface: i < 5 ? "sms" : "web", ageBand: i === 9 ? "18+" : "13-17",
      });
    }
    engine.ingestEvents(events);
    const rows = (entrySurface: string) => {
      const norm = normalizeSliceQuery({
        metric: "verified_signups", groupBy: ["entrySurface"], granularity: "total",
        filter: { city: " NYC ", ageBand: " 13-17 ", campaignId: "all", entrySurface },
      }, "ntwrk");
      if (!norm.ok) throw new Error(norm.error);
      return engine.slice(norm.query).rows;
    };
    expect(rows(" sms ")).toMatchObject([{ dimensions: { entrySurface: "sms" }, value: 5, suppressed: false }]);
    expect(rows(" web ")).toMatchObject([{ dimensions: { entrySurface: "web" }, value: 0, sampleCount: 0, suppressed: true }]);
    expect(rows(" all ")).toHaveLength(2);
  });
});

describe("outreach heatmap local time", () => {
  it("buckets delivered simulated outreach by the member city's local Mon=0 day and hour, not UTC", () => {
    // 2026-12-08T03:00Z is Monday 19:00 in San Francisco and Monday 22:00 in New York.
    const t = Date.UTC(2026, 11, 8, 3, 0, 0);
    const member = (id: string, city: string) => ({
      id,
      city,
      joined: true,
      joinedAt: t - 40 * DAY,
      minor: false,
      state: "active",
      counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
    });
    const state = {
      env: { mode: "game" },
      clock: { now: t, start: t - 40 * DAY },
      members: [member("sf-1", "sf"), member("nyc-1", "nyc")],
      opportunities: [],
      feed: [
        { t, kind: "message", members: ["sf-1"] },
        { t, kind: "message", members: ["nyc-1"] },
      ],
      stats: {},
      requests: [],
    } as unknown as ObsState;
    const messages = state.members.map<SimMessage>(m => ({
      id: `outbound-${m.id}`, ts: t, direction: "outbound", channel: "sms",
      from: "network", to: m.id, memberId: m.id, body: "Hello", status: "delivered",
    }));
    const { engine } = buildAnalyticsEngineFromState(state, "ntwrk", {
      nowMs: t,
      simulatedMessages: [
        ...messages,
        { ...messages[0]!, status: "failed" },
        { ...messages[0]!, system: true },
        { ...messages[0]!, direction: "inbound" },
      ],
    });
    const cells = engine.computeOutreachHeatmap({ appId: "ntwrk" }).cells.filter(c => c.sent > 0);
    expect(cells.map(c => [c.dayOfWeek, c.hour, c.sent]).sort()).toEqual([[0, 19, 1], [0, 22, 1]]);
  });
});

describe("Observatory analytics, trajectories, mocks, and unified sim backend", () => {
  let srv: ObservatoryServer | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await srv?.stop();
    srv = undefined;
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  async function startGameServer() {
    dir = mkdtempSync(join(tmpdir(), "obs-analytics-test-"));
    srv = await createServer({
      port: 0,
      mode: "game",
      tokens: `${ADMIN_TOKEN}:admin@*,${ANALYST_TOKEN}:analyst@*,${REVIEWER_TOKEN}:reviewer@*,${SAFETY_TOKEN}:safety@*`,
      audit: { dir },
      game: { personas: 36, seed: 7, days: 14, pushMs: 10_000, tickMs: 10_000 },
    });
    return srv;
  }

  it("serves analytics endpoints, slice CSV/JSON exports, and guarded SQL enforcement with audit rows", async () => {
    const server = await startGameServer();

    const stepRes = await fetch(`${server.url}/api/control`, {
      method: "POST",
      headers: authHeaders(ADMIN_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ type: "step", ms: 2 * DAY }),
    });
    expect(stepRes.status).toBe(200);

    const [funnelR, cohortsR, tsR, heatR, anomR] = await Promise.all([
      fetch(`${server.url}/api/analytics/funnel`, { headers: authHeaders(ANALYST_TOKEN) }),
      fetch(`${server.url}/api/analytics/cohorts`, { headers: authHeaders(ANALYST_TOKEN) }),
      fetch(`${server.url}/api/analytics/timeseries?granularity=day`, { headers: authHeaders(ANALYST_TOKEN) }),
      fetch(`${server.url}/api/analytics/heatmap`, { headers: authHeaders(ANALYST_TOKEN) }),
      fetch(`${server.url}/api/analytics/anomalies`, { headers: authHeaders(ANALYST_TOKEN) }),
    ]);

    expect(funnelR.status).toBe(200);
    const funnel = await funnelR.json() as { steps: unknown[]; kFloor: number; totalActors: number };
    expect(funnel.kFloor).toBeGreaterThanOrEqual(K_ANONYMITY_FLOOR);
    expect(funnel.steps.length).toBeGreaterThan(0);

    expect(cohortsR.status).toBe(200);
    const cohorts = await cohortsR.json() as { horizons: number[]; rows: { cohortSize: number; suppressed: boolean }[]; kFloor: number };
    expect(cohorts.horizons).toEqual([1, 3, 7, 14, 30]);
    expect(cohorts.kFloor).toBeGreaterThanOrEqual(K_ANONYMITY_FLOOR);
    for (const row of cohorts.rows) {
      if (row.cohortSize < K_ANONYMITY_FLOOR) expect(row.suppressed).toBe(true);
    }

    expect(tsR.status).toBe(200);
    const ts = await tsR.json() as { granularity: string; labels: string[]; series: Record<string, unknown[]> };
    expect(ts.granularity).toBe("day");
    expect(Object.keys(ts.series).sort()).toEqual(["meetings", "messages", "proposals", "signups", "stops", "visits"]);

    expect(heatR.status).toBe(200);
    const heat = await heatR.json() as { cells: unknown[]; templateLift: unknown[] };
    expect(heat.cells).toHaveLength(168);

    expect(anomR.status).toBe(200);
    const anom = await anomR.json() as { alerts: unknown[]; safety: { canaryLeaks: number; teenViolationContacts: number } };
    expect(anom.safety.canaryLeaks).toBe(0);
    expect(anom.safety.teenViolationContacts).toBe(0);

    const sliceJsonR = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: authHeaders(ANALYST_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ metric: "verified_signups", groupBy: ["city"], granularity: "1d", format: "json" }),
    });
    expect(sliceJsonR.status).toBe(200);
    const sliceJson = await sliceJsonR.json() as { metric: string; rows: unknown[]; kFloor: number };
    expect(sliceJson.metric).toBe("verified_signups");
    expect(sliceJson.kFloor).toBeGreaterThanOrEqual(K_ANONYMITY_FLOOR);

    const sliceCsvR = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: authHeaders(ANALYST_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ metric: "verified_signups", groupBy: ["city"], granularity: "day", format: "csv" }),
    });
    expect(sliceCsvR.status).toBe(200);
    expect(sliceCsvR.headers.get("content-type")).toContain("text/csv");

    const sqlForbiddenRole = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: authHeaders(REVIEWER_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ sql: "SELECT day, event_count FROM analytics.funnel_daily" }),
    });
    expect(sqlForbiddenRole.status).toBe(403);

    const sqlBlockedMutate = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: authHeaders(ANALYST_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ sql: "DELETE FROM analytics.funnel_daily" }),
    });
    expect(sqlBlockedMutate.status).toBe(400);

    const sqlBlockedMembers = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: authHeaders(ANALYST_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ sql: "SELECT id, name FROM network.members" }),
    });
    expect(sqlBlockedMembers.status).toBe(400);

    const sqlBlockedPii = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: authHeaders(ANALYST_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ sql: "SELECT * FROM analytics.trajectory_deks" }),
    });
    expect(sqlBlockedPii.status).toBe(400);

    const sqlOk = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: authHeaders(ANALYST_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ sql: "SELECT day, app_id, stage, event_count FROM analytics.funnel_daily" }),
    });
    expect(sqlOk.status).toBe(200);
    const sqlData = await sqlOk.json() as { columns: string[]; rows: unknown[]; truncated: boolean };
    expect(Array.isArray(sqlData.columns)).toBe(true);
    expect(sqlData.truncated).toBe(false);

    const auditEntries = await server.audit.list({ limit: 50 });
    expect(auditEntries.some(e => e.action === "read_analytics")).toBe(true);
    expect(auditEntries.some(e => e.action === "read_analytics_sql" && e.ok === true)).toBe(true);
  });

  it("counts actual simulated invitations, attendance and day 30 replies by recipient and referral", async () => {
    const server = await startGameServer();
    const game = await server.source("game", "ntwrk") as GameSource;
    const state = game.state();
    const now = state.clock.now, joinedAt = now - 30 * DAY - HOUR;
    const members = state.members.filter(m => !m.minor).slice(0, 6).map((m, i) => ({
      ...m, joined: true, joinedAt, invitedBy: i === 0 ? "referrer" : undefined,
      counters: { ...m.counters, meetings: 1 },
    }));
    expect(members).toHaveLength(6);
    const [a, b, c] = members.map(m => m.id);
    const opportunity: ObsOpportunity = {
      id: "plan", kind: "group", participants: [a!, b!, c!], alternates: [], source: "engine",
      state: "PROPOSED", createdAt: joinedAt, updatedAt: now, status: {}, enjoyment: {},
      generator: "local", city: "nyc", objective: "walk", score: 1, explanations: {}, exploration: false,
      review: { queuedAt: joinedAt, deadline: joinedAt + DAY },
    };
    const messages: SimMessage[] = [];
    const counts = (channel?: string, fromMs?: number) => {
      const { engine } = buildAnalyticsEngineFromState({
        ...state, members, opportunities: [opportunity],
        feed: [{ seq: 1, t: now, kind: "proposal", text: "Review pending", members: members.map(m => m.id) }],
      }, "ntwrk", { simulatedMessages: messages });
      return Object.fromEntries(engine.computeFunnel({ channel, fromMs }).steps.map(step => [step.stage, step.count]));
    };
    expect(counts()).toMatchObject({ first_proposal: 0, first_irl_meeting: 0, retained_d30: 0 });
    const probe = game.world.channel.send(a!, "Available for a walk?", {
      meta: { type: "probe", proactive: true, probe: { key: opportunity.id, category: "social" } },
    });
    messages.push(probe);
    expect(counts().first_proposal).toBe(0);
    opportunity.review = { queuedAt: joinedAt, deadline: joinedAt + DAY, decision: "approve", approver: "judge", decidedAt: joinedAt };
    messages.push({ ...probe, memberId: b!, status: "failed" }, { ...probe, memberId: c!, meta: { ...probe.meta, proactive: false } });
    messages.push({ ...probe, memberId: members[5]!.id }, game.world.channel.receive(c!, "I'm back"));
    opportunity.state = "COMPLETED";
    opportunity.status = { [a!]: "attended", [b!]: "attended", [c!]: "no_show" };
    expect(counts()).toMatchObject({ first_proposal: 1, first_irl_meeting: 2, retained_d30: 1 });
    expect(counts("referral")).toMatchObject({ first_proposal: 1, first_irl_meeting: 1, retained_d30: 0 });
    expect(counts("organic", now - 1).retained_d30).toBe(1);
  });

  it("keeps simulated visits, onboarding, historical counters and feed items out of real analytics", async () => {
    const server = await startGameServer();
    const source = await server.source("game", "ntwrk");
    const state = source.state();
    const joinedAt = state.clock.now - 35 * DAY;
    const members = state.members.slice(0, 5).map(m => ({
      ...m, joinedAt, joined: true, declined: false, counters: { ...m.counters, meetings: 1 },
    }));
    expect(members).toHaveLength(5);
    const { engine } = buildAnalyticsEngineFromState({
      ...state, members, env: { ...state.env, mode: "real" }, opportunities: [],
      feed: [{ seq: 1, t: state.clock.now, kind: "proposal", text: "Review pending", members: members.map(m => m.id) }],
    }, "ntwrk");
    const counts = Object.fromEntries(engine.computeFunnel().steps.map(({ stage, count }) => [stage, count]));
    expect(counts).toMatchObject({ signup_verified: 5, site_visit: 0, onboarding_completed: 0, retained_d30: 0 });
    expect(engine.computeOutreachHeatmap().totalSent).toBe(0);
  });

  it("enforces trajectory RBAC (analyst redacted, safety decrypted) and DEK crypto-shredding", async () => {
    const server = await startGameServer();
    const src = await server.source("game", "ntwrk");
    expect(src).toBeInstanceOf(GameSource);
    const game = src as GameSource;

    const personId = "11111111-1111-4111-8111-111111111111";
    const traceId = "trace-shred-check";
    game.recordTrajectorySpan({
      schemaVersion: 1,
      traceId,
      spanId: "sp-shred-1",
      app: "ntwrk",
      city: "nyc",
      kind: "llm",
      name: "llm.chat_completions",
      startedAt: game.state().clock.now,
      durationMs: 120,
      entityType: "member",
      entityId: "m1",
      personId,
      status: "ok",
      metrics: { model: "gpt-6-luna", inputTokens: 20, outputTokens: 10, costMicros: 50 },
      payload: { prompt: "Invite Alice to coffee", contact: "alice@example.com" },
    });

    const listAnalystR = await fetch(`${server.url}/api/trajectories`, { headers: authHeaders(ANALYST_TOKEN) });
    expect(listAnalystR.status).toBe(200);
    const listAnalyst = await listAnalystR.json() as { traces: { traceId: string }[]; hotTail: { payload?: unknown }[] };
    expect(listAnalyst.traces.some(t => t.traceId === traceId)).toBe(true);
    expect(JSON.stringify(listAnalyst)).not.toContain(personId);
    for (const sp of listAnalyst.hotTail) expect(sp.payload).toBeUndefined();

    const safety = { headers: authHeaders(SAFETY_TOKEN) };
    for (const path of ["", `/${traceId}`, `/${traceId}?decrypt=0`]) {
      const response = await fetch(`${server.url}/api/trajectories${path}`, safety);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(personId);
      expect(text).not.toContain("Invite Alice");
    }

    const detailAnalystR = await fetch(`${server.url}/api/trajectories/${traceId}?decrypt=1`, { headers: authHeaders(ANALYST_TOKEN) });
    expect(detailAnalystR.status).toBe(200);
    const detailAnalyst = await detailAnalystR.json() as { spans: { payloadState: string; payload?: unknown }[] };
    expect(detailAnalyst.spans).toHaveLength(1);
    expect(detailAnalyst.spans[0]!.payloadState).toBe("redacted");
    expect(detailAnalyst.spans[0]!.payload).toBeUndefined();

    const detailSafetyR = await fetch(`${server.url}/api/trajectories/${traceId}?decrypt=1`, { headers: authHeaders(SAFETY_TOKEN) });
    expect(detailSafetyR.status).toBe(200);
    const detailSafety = await detailSafetyR.json() as { spans: { payloadState: string; payload?: Record<string, unknown> }[] };
    expect(detailSafety.spans[0]!.payloadState).toBe("decrypted");
    expect(JSON.stringify(detailSafety.spans[0]!.payload)).not.toContain("alice@example.com");

    await game.shredTrajectoryPerson(personId);
    const detailShreddedR = await fetch(`${server.url}/api/trajectories/${traceId}?decrypt=1`, { headers: authHeaders(SAFETY_TOKEN) });
    expect(detailShreddedR.status).toBe(200);
    const detailShredded = await detailShreddedR.json() as { spans: { payloadState: string; payload?: { status?: string } }[] };
    expect(detailShredded.spans[0]!.payloadState).toBe("shredded");
    expect(detailShredded.spans[0]!.payload?.status).toBe("[crypto-shredded]");

    const minorTraceId = "trace-minor-redacted";
    game.recordTrajectorySpan({
      schemaVersion: 1,
      traceId: minorTraceId,
      spanId: "sp-minor-1",
      app: "ntwrk",
      city: "nyc",
      kind: "turn",
      name: "minor.turn",
      startedAt: game.state().clock.now,
      durationMs: 10,
      isMinor: true,
      status: "ok",
      payload: { secret: "should never be shown" },
    });
    const detailMinorR = await fetch(`${server.url}/api/trajectories/${minorTraceId}?decrypt=1`, { headers: authHeaders(SAFETY_TOKEN) });
    expect(detailMinorR.status).toBe(200);
    const detailMinor = await detailMinorR.json() as { spans: { payloadState: string; payload?: unknown }[] };
    expect(detailMinor.spans).toHaveLength(1);
    expect(detailMinor.spans[0]!.payloadState).toBe("redacted");
    expect(detailMinor.spans[0]!.payload).toBeUndefined();
  });

  it("wires unified sim controls, speed presets, levels, and embedded mocks cleanly", async () => {
    const server = await startGameServer();

    const levelsR = await fetch(`${server.url}/api/levels`, { headers: authHeaders(ADMIN_TOKEN) });
    expect(levelsR.status).toBe(200);
    const levels = await levelsR.json() as { id: string; kind: string }[];
    expect(levels.some(l => l.id === "city_launch" && l.kind === "unified")).toBe(true);
    expect(levels.some(l => l.id === "high_volume_stress" && l.kind === "unified")).toBe(true);

    const control = (body: unknown) =>
      fetch(`${server.url}/api/control`, {
        method: "POST",
        headers: authHeaders(ADMIN_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
        body: JSON.stringify(body),
      });

    expect((await control({ type: "set_response_mode", mode: "hybrid" })).status).toBe(200);
    expect((await control({ type: "set_llm_budget", maxCostUsd: 2.5, maxRequests: 120 })).status).toBe(200);
    expect((await control({ type: "speed", speed: "turbo" })).status).toBe(200);
    expect((await control({ type: "teen_stop", stop: true })).status).toBe(200);
    expect((await control({ type: "trigger_world_event", event: "viral_mention", city: "nyc" })).status).toBe(200);

    const chaosPost = await fetch(`${server.url}/api/mocks/chaos`, {
      method: "POST",
      headers: authHeaders(ADMIN_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({
        id: "chaos-x-429",
        service: "x",
        probability: 1,
        fault: { kind: "http_error", status: 429, retryAfterSec: 30 },
        enabled: true,
      }),
    });
    expect(chaosPost.status).toBe(200);
    const chaosAfterPost = await chaosPost.json() as { ok: boolean; rules: { id: string }[] };
    expect(chaosAfterPost.ok).toBe(true);
    expect(chaosAfterPost.rules.some(r => r.id === "chaos-x-429")).toBe(true);

    const trafficR = await fetch(`${server.url}/api/mocks/traffic`, { headers: authHeaders(ADMIN_TOKEN) });
    expect(trafficR.status).toBe(200);
    const traffic = await trafficR.json() as { entries: unknown[]; baseUrl: string | null };
    expect(traffic.baseUrl).toContain("http://127.0.0.1:");

    const chaosDel = await fetch(`${server.url}/api/mocks/chaos/chaos-x-429`, {
      method: "DELETE",
      headers: authHeaders(ADMIN_TOKEN, { [MODE_HEADER]: "game" }),
    });
    expect(chaosDel.status).toBe(200);
    const chaosAfterDel = await chaosDel.json() as { ok: boolean; rules: { id: string }[] };
    expect(chaosAfterDel.rules).toHaveLength(0);

    const resetUnified = await control({ type: "reset", scenario: "city_launch", personas: 24, seed: 3, responseMode: "canned" });
    expect(resetUnified.status).toBe(200);
    expect((await control({ type: "step", ms: 6 * HOUR })).status).toBe(200);

    const stateR = await fetch(`${server.url}/api/state`, { headers: authHeaders(ADMIN_TOKEN) });
    const state = await stateR.json() as { game?: { unified?: { scenarioId?: string; mockBaseUrl?: string; scorecard?: { totalScore: number } } } };
    expect(state.game?.unified?.scenarioId).toBe("city_launch");
    expect(state.game?.unified?.mockBaseUrl).toContain("http://127.0.0.1:");
    expect(state.game?.unified?.scorecard).toBeDefined();
  });

  it.each([false, true])("refuses /api/mocks/* and unified game controls with 403 real_only (audit path unavailable: %s)", async auditUnavailable => {
    dir = mkdtempSync(join(tmpdir(), "obs-realonly-test-"));
    const auditPath = join(dir, "audit");
    if (auditUnavailable) writeFileSync(auditPath, "");
    srv = await createServer({
      port: 0,
      realOnly: true,
      platformEnv: "dev",
      tokens: `${ADMIN_TOKEN}:admin@*`,
      audit: { dir: auditPath },
      real: { url: undefined },
    });

    const trafficR = await fetch(`${srv.url}/api/mocks/traffic`, { headers: authHeaders(ADMIN_TOKEN) });
    expect(trafficR.status).toBe(403);
    expect((await trafficR.json() as { code: string }).code).toBe("real_only");

    const chaosR = await fetch(`${srv.url}/api/mocks/chaos`, { headers: authHeaders(ADMIN_TOKEN) });
    expect(chaosR.status).toBe(403);
    expect((await chaosR.json() as { code: string }).code).toBe("real_only");

    const ctrlR = await fetch(`${srv.url}/api/control`, {
      method: "POST",
      headers: authHeaders(ADMIN_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "real" }),
      body: JSON.stringify({ type: "set_response_mode", mode: "hybrid" }),
    });
    expect(ctrlR.status).toBe(403);
    expect((await ctrlR.json() as { code: string }).code).toBe("real_only");
  });

  it("suppresses funnel totalActors, ratios, shares, and medianTimeFromPrevMs on sensitive slices without k-anonymity leaks", async () => {
    const server = await startGameServer();
    expect((await fetch(`${server.url}/api/control`, {
      method: "POST",
      headers: authHeaders(ADMIN_TOKEN, { "content-type": "application/json", [MODE_HEADER]: "game" }),
      body: JSON.stringify({ type: "step", ms: 2 * DAY }),
    })).status).toBe(200);

    const sensitiveRes = await fetch(`${server.url}/api/analytics/funnel?ageBand=13-17`, {
      headers: authHeaders(ANALYST_TOKEN),
    });
    expect(sensitiveRes.status).toBe(200);
    const liveFunnel = await sensitiveRes.json() as FunnelResult;
    if (liveFunnel.steps.some(s => s.suppressed) || liveFunnel.dropOffReasons.some(r => r.suppressed)) {
      expect(liveFunnel.totalActors).toBe(0);
    }
    for (let i = 0; i < liveFunnel.steps.length; i++) {
      const step = liveFunnel.steps[i]!;
      const prev = i > 0 ? liveFunnel.steps[i - 1]! : step;
      if (step.suppressed || prev.suppressed) {
        expect(step.conversionFromPrev).toBe(0);
        expect(step.medianTimeFromPrevMs).toBeNull();
      }
    }

    const start = Date.UTC(2026, 9, 5, 12);
    const teenEvent = (id: number, stage: FunnelEvent["stage"], actorKey: string, offsetMs = 0): FunnelEvent => ({
      eventId: `ev_${id}`,
      occurredAt: start + offsetMs,
      appId: "friends",
      city: "nyc",
      stage,
      actorKey,
      ageBand: "13-17",
    });

    const engine = new AnalyticsEngine({ clock: new SimClock(start) });
    const events: FunnelEvent[] = [];
    for (let i = 0; i < 3; i++) {
      events.push(teenEvent(i, "site_visit", `teen_${i}`, 0));
      events.push(teenEvent(10 + i, "cta_triggered", `teen_${i}`, 1_000));
    }
    for (let i = 0; i < 3; i++) events.push(teenEvent(20 + i, "cta_triggered", `actor_${i}`, 2_000));
    engine.ingestEvents(events);

    const funnel = engine.computeFunnel({ appId: "friends", ageBand: "13-17" });
    const siteVisit = funnel.steps.find(s => s.stage === "site_visit")!;
    const cta = funnel.steps.find(s => s.stage === "cta_triggered")!;
    expect(siteVisit.suppressed).toBe(true);
    expect(siteVisit.count).toBe(0);
    expect(cta.count).toBe(6);
    expect(cta.conversionFromPrev).toBe(0);
    expect(cta.conversionFromStart).toBe(0);
    expect(cta.medianTimeFromPrevMs).toBeNull();
    expect(funnel.totalActors).toBe(0);

    const sparseDeltaEngine = new AnalyticsEngine({ clock: new SimClock(start) });
    const sparseEvents: FunnelEvent[] = [];
    for (let i = 0; i < 6; i++) sparseEvents.push(teenEvent(100 + i, "site_visit", `sv_${i}`, 0));
    for (let i = 0; i < 3; i++) sparseEvents.push(teenEvent(110 + i, "cta_triggered", `sv_${i}`, 1_500));
    for (let i = 0; i < 3; i++) sparseEvents.push(teenEvent(120 + i, "cta_triggered", `only_cta_${i}`, 2_500));
    sparseDeltaEngine.ingestEvents(sparseEvents);
    const sparseFunnel = sparseDeltaEngine.computeFunnel({ appId: "friends", ageBand: "13-17" });
    const sparseCta = sparseFunnel.steps.find(s => s.stage === "cta_triggered")!;
    expect(sparseCta.suppressed).toBe(false);
    expect(sparseCta.count).toBe(6);
    expect(sparseCta.medianTimeFromPrevMs).toBeNull();

    const rollupEngine = new AnalyticsEngine({ clock: new SimClock(start) });
    rollupEngine.ingestRollups([
      {
        day: "2026-10-05",
        appId: "friends",
        city: "nyc",
        desireLane: null,
        channel: null,
        campaignId: null,
        ageBand: "13-17",
        stage: "site_visit",
        eventCount: 3,
        uniqueActors: 3,
        medianTtfvMs: 500,
      },
      {
        day: "2026-10-05",
        appId: "friends",
        city: "nyc",
        desireLane: null,
        channel: null,
        campaignId: null,
        ageBand: "13-17",
        stage: "cta_triggered",
        eventCount: 6,
        uniqueActors: 6,
        medianTtfvMs: 1_200,
      },
    ]);
    const rollupFunnel = rollupEngine.computeFunnel({ appId: "friends", ageBand: "13-17" });
    expect(rollupFunnel.steps.find(s => s.stage === "site_visit")?.suppressed).toBe(true);
    const rollupCta = rollupFunnel.steps.find(s => s.stage === "cta_triggered")!;
    expect(rollupCta.conversionFromPrev).toBe(0);
    expect(rollupCta.conversionFromStart).toBe(0);
    expect(rollupCta.medianTimeFromPrevMs).toBeNull();
    expect(rollupFunnel.totalActors).toBe(0);

    const dropEngine = new AnalyticsEngine({ clock: new SimClock(start) });
    const dropEvents: FunnelEvent[] = [];
    for (let i = 0; i < 6; i++) dropEvents.push({ ...teenEvent(200 + i, "site_visit", `actor_${i}`), churnReason: "drop_pre_verify" });
    for (let i = 0; i < 2; i++) dropEvents.push({ ...teenEvent(210 + i, "site_visit", `teen_${i}`), churnReason: "churn_explicit_stop" });
    dropEngine.ingestEvents(dropEvents);
    const dropFunnel = dropEngine.computeFunnel({ appId: "friends", ageBand: "13-17" });
    const shown = dropFunnel.dropOffReasons.find(r => r.reason === "drop_pre_verify")!;
    const hidden = dropFunnel.dropOffReasons.find(r => r.reason === "churn_explicit_stop")!;
    expect(hidden.suppressed).toBe(true);
    expect(hidden.count).toBe(0);
    expect(shown.count).toBe(6);
    expect(shown.share).toBe(0);
    expect(dropFunnel.totalActors).toBe(0);
  });

  it("suppresses cohort retention for a horizon whose eligible members are below the k-anonymity floor", () => {
    const weekStart = Date.UTC(2026, 9, 5, 0, 0, 0);
    const clock = new SimClock(weekStart + 30 * DAY + HOUR);
    const engine = new AnalyticsEngine({ clock });
    const members: MemberLifecycleRecord[] = [
      { memberKey: "early_0", appId: "slop", city: "nyc", joinedAt: weekStart, ageBand: "18+", activeDays: [1, 3, 7, 14, 30] },
    ];
    for (let i = 1; i < 10; i++) {
      members.push({ memberKey: `late_${i}`, appId: "slop", city: "nyc", joinedAt: weekStart + 6 * DAY + 23 * HOUR, ageBand: "18+", activeDays: [1] });
    }
    engine.ingestMembers(members);
    const cohorts = engine.computeCohortMatrix({ appId: "slop" });
    expect(cohorts.rows).toHaveLength(1);
    expect(cohorts.rows[0]?.cohortSize).toBe(10);
    expect(cohorts.rows[0]?.suppressed).toBe(false);
    expect(cohorts.rows[0]?.retention[30]).toBeNull();
    expect(cohorts.rows[0]?.retention[1]).toBe(1);
  });

  it("suppresses cohort retention at 4 eligible members, just below the k-anonymity floor", () => {
    const weekStart = Date.UTC(2026, 9, 5, 0, 0, 0);
    const clock = new SimClock(weekStart + 30 * DAY + HOUR);
    const engine = new AnalyticsEngine({ clock });
    const members: MemberLifecycleRecord[] = [];
    for (let i = 0; i < 4; i++) {
      members.push({ memberKey: `early_${i}`, appId: "slop", city: "nyc", joinedAt: weekStart, ageBand: "18+", activeDays: i < 2 ? [1, 30] : [1] });
    }
    for (let i = 0; i < 6; i++) {
      members.push({ memberKey: `late_${i}`, appId: "slop", city: "nyc", joinedAt: weekStart + 6 * DAY + 23 * HOUR, ageBand: "18+", activeDays: [1] });
    }
    engine.ingestMembers(members);
    const cohorts = engine.computeCohortMatrix({ appId: "slop" });
    expect(cohorts.rows).toHaveLength(1);
    expect(cohorts.rows[0]?.cohortSize).toBe(10);
    expect(cohorts.rows[0]?.suppressed).toBe(false);
    expect(cohorts.rows[0]?.retention[30]).toBeNull();
    expect(cohorts.rows[0]?.retention[1]).toBe(1);
  });

  it("shows cohort retention at 5 eligible members, exactly at the k-anonymity floor", () => {
    const weekStart = Date.UTC(2026, 9, 5, 0, 0, 0);
    const clock = new SimClock(weekStart + 30 * DAY + HOUR);
    const engine = new AnalyticsEngine({ clock });
    const members: MemberLifecycleRecord[] = [];
    for (let i = 0; i < 5; i++) {
      members.push({ memberKey: `early_${i}`, appId: "slop", city: "nyc", joinedAt: weekStart, ageBand: "18+", activeDays: i < 2 ? [1, 30] : [1] });
    }
    for (let i = 0; i < 5; i++) {
      members.push({ memberKey: `late_${i}`, appId: "slop", city: "nyc", joinedAt: weekStart + 6 * DAY + 23 * HOUR, ageBand: "18+", activeDays: [1] });
    }
    engine.ingestMembers(members);
    const cohorts = engine.computeCohortMatrix({ appId: "slop" });
    expect(cohorts.rows).toHaveLength(1);
    expect(cohorts.rows[0]?.cohortSize).toBe(10);
    expect(cohorts.rows[0]?.suppressed).toBe(false);
    expect(cohorts.rows[0]?.retention[30]).toBe(0.4);
    expect(cohorts.rows[0]?.retention[1]).toBe(1);
  });

  it("does not count opt-outs with no known member under a city or age-band filter", () => {
    const at = Date.UTC(2026, 11, 1, 12);
    const engine = new AnalyticsEngine({ clock: new SimClock(at) });
    const state = {
      clock: { now: at },
      members: [
        { id: "nyc-adult", city: "nyc", minor: false, invitedBy: "friend-1" },
        { id: "sf-minor", city: "sf", minor: true },
      ],
      feed: [
        { seq: 1, t: at, kind: "opt_out", text: "gone opted out", members: ["gone-member"] },
        { seq: 2, t: at, kind: "opt_out", text: "nyc opted out", members: ["nyc-adult"] },
        { seq: 3, t: at, kind: "opt_out", text: "sf opted out", members: ["sf-minor"] },
        { seq: 4, t: at, kind: "opt_out", text: "someone opted out" },
      ],
    } as unknown as ObsState;
    const stops = (filter: Parameters<typeof computeTimeSeries>[3]) =>
      computeTimeSeries(engine, state, "day", filter).series.stops.reduce((sum, point) => sum + point.value, 0);
    expect(stops({ city: "sf" })).toBe(1);
    expect(stops({ ageBand: "13-17" })).toBe(1);
    expect(stops({ city: "nyc", ageBand: "18+" })).toBe(1);
    expect(stops({ channel: "referral" })).toBe(1);
    expect(stops({ channel: "organic" })).toBe(1);
    expect(stops({ desireLane: "nonexistent_lane" })).toBe(0);
    expect(stops({ campaignId: "camp-1" })).toBe(0);
    expect(stops({ entrySurface: "sms" })).toBe(0);
    expect(stops({})).toBe(4);
  });

  it("counts only attended participants as first IRL meetings", () => {
    const at = Date.UTC(2026, 11, 1, 12);
    const attended = Array.from({ length: 6 }, (_, i) => `attended-${i}`);
    const absent = Array.from({ length: 6 }, (_, i) => `absent-${i}`);
    const status: Record<string, string> = {};
    for (const id of attended) status[id] = "attended";
    absent.forEach((id, i) => { status[id] = i % 2 ? "no_show" : "cancelled_with_notice"; });
    const state = {
      env: { mode: "game" },
      clock: { now: at, start: at - 30 * DAY },
      members: [...attended, ...absent].map(id => ({
        id, city: "nyc", minor: false, joined: true, joinedAt: at - 30 * DAY,
        counters: { msgsIn: 1, proactive: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
      })),
      opportunities: [{
        id: "opp-1", participants: [...attended, ...absent], status, enjoyment: {},
        state: "COMPLETED", category: "social", objective: "Meet", city: "nyc",
        createdAt: at - DAY, meetingAt: at - HOUR, updatedAt: at,
      }],
      feed: [],
      requests: [],
      stats: {},
    } as unknown as ObsState;
    const { engine } = buildAnalyticsEngineFromState(state, "friends");
    const funnel = engine.computeFunnel({ appId: "friends" });
    expect(funnel.steps.find(s => s.stage === "first_irl_meeting")?.count).toBe(6);
  });
});
