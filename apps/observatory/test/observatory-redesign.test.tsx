import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import { DAY } from "@thenetwork/core";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import type { ObsMember, ObsOpportunity } from "../src/types.ts";
import { installDom } from "./dom.ts";

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const counters = () => ({ msgsIn: 2, msgsOut: 3, proactive: 1, proposals: 2, accepted: 1, meetings: 1, enjoymentSum: 0.9, enjoymentN: 1 });

function makeMember(id: string, name: string, age: number, minor: boolean): ObsMember {
  return {
    id, name, city: "nyc", area: "East Village", state: "normal", joined: true, joinedAt: NOW - 10 * DAY,
    minor, age, counters: counters(),
  };
}

function makeOpp(id: string, participants: string[], category: ObsOpportunity["category"]): ObsOpportunity {
  return {
    id, kind: "intro", source: "network", generator: "activity_partner", category, city: "nyc",
    objective: "Weekend climbing session", score: 0.81, explanations: {}, exploration: false,
    participants, alternates: [], state: "IN_REVIEW", status: {}, enjoyment: {},
    createdAt: NOW - 3_600_000, updatedAt: NOW - 1_800_000,
    review: {
      queuedAt: NOW - 3_600_000,
      deadline: NOW + 7_200_000,
      judgeVerdict: "flag",
      exceptionReason: "minor_strict_rubric",
      judgeExplanation: "Held for staff confirmation of teen public activity.",
    },
  };
}

test("teen review approval follows teenFriendAgeRule and surfaces review judge explanation", async () => {
  const window = new Window({ url: "http://127.0.0.1" });
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { store } = await import("../web/store.ts");
  const { approveBlock, ReviewQueue } = await import("../web/review.tsx");
  const { createRoot } = await import("react-dom/client");
  const before = { app: store.app, mode: store.mode, me: store.me, env: store.env, clock: store.clock, members: new Map(store.members), opps: new Map(store.opps), ui: store.ui };
  const box = window.document.createElement("div");
  window.document.body.append(box);
  const root = createRoot(box as unknown as HTMLElement);
  try {
    const setupApp = (app: string) => {
      store.app = app;
      store.me = { id: "rev", roles: ["reviewer"], grants: [{ role: "reviewer", app: "*" }], via: "token" };
      store.env = { mode: "game", app, label: "SIM", dataset: "sim", capabilities: { canStep: true, canIntervene: true, hiddenTruth: false, readOnly: false, staffActions: true } };
      store.clock = { now: NOW, start: NOW - 10 * DAY, day: 10, playing: false, speed: 0, waitingForPlayer: false };
      store.members = new Map([
        ["t16", makeMember("t16", "Sam Teen", 16, true)],
        ["t17", makeMember("t17", "Alex Teen", 17, true)],
        ["a19", makeMember("a19", "Jordan Adult", 19, false)],
        ["t13", makeMember("t13", "Casey Young", 13, true)],
      ]);
    };
    store.mode = "game";
    setupApp("friends");
    const okTeen = makeOpp("opp-teen-ok", ["t16", "t17"], "social");
    const badAdult = makeOpp("opp-teen-adult", ["t16", "a19"], "social");
    const badGap = makeOpp("opp-teen-gap", ["t13", "t17"], "social");
    const badLane = makeOpp("opp-teen-romance", ["t16", "t17"], "romance");
    expect(approveBlock(okTeen)).toBeUndefined();
    expect(approveBlock(badAdult)).toContain("19");
    expect(approveBlock(badGap)).toContain("2 years");
    expect(approveBlock(badLane)).toContain("friendship");

    setupApp("slop");
    expect(approveBlock(okTeen)).toContain("never introduced");

    setupApp("friends");
    store.opps = new Map([[okTeen.id, okTeen]]);
    store.setUI({ focus: null, reviewView: "pending" });
    await act(async () => { root.render(createElement(ReviewQueue)); });
    expect(box.textContent).toContain("Held for staff confirmation of teen public activity.");
    expect(box.textContent).toContain("minor strict rubric");
    const approveBtn = [...box.querySelectorAll("button")].find(b => b.textContent === "Approve");
    expect(approveBtn).toBeTruthy();
    expect(approveBtn!.disabled).toBe(false);
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(store, before);
    restore();
    await window.happyDOM.close();
  }
});

test("drawer resize modes, visual analytics sub-tabs, and mock traffic panel render cleanly", async () => {
  const api = await serveHttp({
    hostname: "127.0.0.1", port: 0,
    fetch: async req => {
      const u = new URL(req.url);
      if (u.pathname === "/api/analytics/funnel") {
        return Response.json({
          steps: [
            { stage: "outreach_sent", count: 120, suppressed: false, conversionFromPrev: 1, conversionFromStart: 1, medianTimeFromPrevMs: null },
            { stage: "signup_verified", count: 48, suppressed: false, conversionFromPrev: 0.4, conversionFromStart: 0.4, medianTimeFromPrevMs: 3_600_000 },
            { stage: "first_irl_meeting", count: 18, suppressed: false, conversionFromPrev: 0.375, conversionFromStart: 0.15, medianTimeFromPrevMs: 86_400_000 },
          ],
          dropOffReasons: [{ reason: "drop_pre_verify", count: 32, share: 0.44, suppressed: false }],
          totalActors: 120,
          kFloor: 5,
        });
      }
      if (u.pathname === "/api/analytics/timeseries") {
        return Response.json({
          granularity: "day",
          labels: ["Nov 23", "Nov 24", "Nov 25"],
          series: {
            visits: [{ ts: 1, label: "Nov 23", value: 40 }, { ts: 2, label: "Nov 24", value: 55 }, { ts: 3, label: "Nov 25", value: 70 }],
            signups: [{ ts: 1, label: "Nov 23", value: 12 }, { ts: 2, label: "Nov 24", value: 18 }, { ts: 3, label: "Nov 25", value: 24 }],
            proposals: [{ ts: 1, label: "Nov 23", value: 8 }, { ts: 2, label: "Nov 24", value: 10 }, { ts: 3, label: "Nov 25", value: 14 }],
            meetings: [{ ts: 1, label: "Nov 23", value: 3 }, { ts: 2, label: "Nov 24", value: 5 }, { ts: 3, label: "Nov 25", value: 7 }],
            messages: [{ ts: 1, label: "Nov 23", value: 60 }, { ts: 2, label: "Nov 24", value: 80 }, { ts: 3, label: "Nov 25", value: 95 }],
            stops: [{ ts: 1, label: "Nov 23", value: 1 }, { ts: 2, label: "Nov 24", value: 0 }, { ts: 3, label: "Nov 25", value: 1 }],
          },
        });
      }
      if (u.pathname === "/api/analytics/anomalies") {
        return Response.json({
          alerts: [],
          safety: { canaryLeaks: 0, teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 0 },
          intentDemand: [{ appId: "ntwrk", city: "nyc", desireLane: "climbing", openRequests7d: 14, fulfilledProposals7d: 8, unfulfilledDemandRatio: 0.43, teenEligible: true }],
        });
      }
      if (u.pathname === "/api/analytics/cohorts") {
        return Response.json({
          horizons: [1, 3, 7, 14, 30],
          rows: [{ cohortWeek: "2026-W46", cohortSize: 24, suppressed: false, retention: { 1: 0.8, 3: 0.65, 7: 0.5, 14: 0.42, 30: 0.35 } }],
          drivers: [{ driverId: "met_week1", label: "Met in week 1", exposedCount: 14, baselineCount: 10, exposedD30Rate: 0.6, baselineD30Rate: 0.2, lift: 0.4, suppressed: false }],
          kFloor: 5,
        });
      }
      if (u.pathname === "/api/analytics/heatmap") {
        return Response.json({
          cells: [{ dayOfWeek: 2, hour: 18, sent: 30, delivered: 30, clicked: 12, replied: 9, converted: 4, stopped: 1, bounced: 0, rateLimited429: 0, replyRate: 0.3, clickRate: 0.4, conversionRate: 0.13, stopRate: 0.03, bounceRate: 0, rateLimit429Rate: 0 }],
          templateLift: [{ templateId: "warm_v2", personaId: "p1", channel: "sms", sent: 30, replyRate: 0.3, conversionRate: 0.13, stopRate: 0.03, stopGuardrailBreached: false }],
          totalSent: 30,
        });
      }
      if (u.pathname === "/api/trajectories") {
        return Response.json({
          traces: [{ traceId: "tr_demo_001", appId: "ntwrk", city: "nyc", kind: "llm", entityType: "member", entityId: "m1", personId: null, status: "ok", model: "gpt-6-luna", spanCount: 1, inputTokens: 120, outputTokens: 45, costMicros: 400, durationMs: 220, flags: [], storageDriver: "memory", objectKey: "k", byteOffset: 0, byteLength: 10, startedAt: NOW }],
          hotTail: [],
          driver: "memory",
        });
      }
      if (u.pathname === "/api/trajectories/tr_demo_001") {
        return Response.json({
          traceId: "tr_demo_001",
          manifest: null,
          spans: [{ schemaVersion: 1, traceId: "tr_demo_001", spanId: "sp_1", app: "ntwrk", kind: "llm", name: "review_judge", startedAt: NOW, durationMs: 220, status: "ok", payloadState: "shredded", metrics: { model: "gpt-6-luna", inputTokens: 120, outputTokens: 45, costMicros: 400 } }],
        });
      }
      if (u.pathname === "/api/analytics/slice") {
        const body = await req.json() as { sql?: string };
        if (body.sql) return Response.json({ columns: ["day", "actors"], rows: [{ day: "2026-11-25", actors: 24 }], truncated: false });
        return Response.json({ metric: "verified_signups", granularity: "day", groupBy: ["city"], rows: [{ bucket: "2026-11-25", dimensions: { city: "nyc" }, value: 24, sampleCount: 24, suppressed: false }], kFloor: 5 });
      }
      if (u.pathname === "/api/mocks/traffic") {
        return Response.json({
          entries: [{ id: "req1", seq: 1, ts: NOW, service: "blooio", method: "POST", path: "/v1/messages", status: 429, latencyMs: 42, chaosApplied: "blooio_429", webhook: true, webhookTriggered: ["delivery"] }],
          stats: { total: 1, byService: { blooio: 1 }, byStatus: { "429": 1 } },
          baseUrl: "http://127.0.0.1:4999",
        });
      }
      if (u.pathname === "/api/mocks/chaos") {
        return Response.json({ rules: [{ id: "blooio_429", service: "blooio", probability: 1, fault: { kind: "rate_limit_spike" }, enabled: true }] });
      }
      if (u.pathname === "/api/mocks/manifest") {
        return Response.json({
          ok: true,
          healthy: true,
          mode: "game",
          baseUrl: "http://127.0.0.1:4999",
          summary: { total: 2, verified: 1, unverified: 1, stale: 0 },
          services: [
            { service: "blooio", kind: "http", provider: "vibestack-custom", status: "verified", baseUrlEnv: "BLOOIO_API_BASE_URL" },
            { service: "surplus", kind: "llm", provider: "vibestack-custom", status: "unverified", baseUrlEnv: "SURPLUS_BASE_URL" },
          ],
        });
      }
      if (u.pathname === "/api/mocks/control/fault") {
        return Response.json({ ok: true, armed: [{ path: "/llm/", status: 429, remaining: 1 }] });
      }
      if (u.pathname === "/api/mocks/control/requests") {
        return Response.json({ ok: true, requests: [{ id: "cr1", ts: NOW, method: "POST", path: "/llm/surplus/v1/chat/completions", status: 200, durationMs: 18 }] });
      }
      if (u.pathname === "/api/mocks/control/state") {
        return Response.json({ ok: true, namespace: "default", state: { blooio: { messages: 1 } } });
      }
      if (u.pathname === "/api/mocks/control/reset") {
        return Response.json({ ok: true, reset: true });
      }
      if (u.pathname === "/api/levels") {
        return Response.json([{ id: "city_launch", title: "City Launch", description: "Launch NYC", days: 14, kind: "unified" }]);
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    },
  });
  const window = new Window({ url: api.url.href });
  const nativeFetch = globalThis.fetch;
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;
  const box = window.document.createElement("div");
  window.document.body.append(box);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(box as unknown as HTMLElement);
  const { store } = await import("../web/store.ts");
  const { Drawer } = await import("../web/drawer.tsx");
  const wait = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 300; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
    throw Error(`Timed out waiting for ${label}\nBOX: ${box.textContent ?? ""}`);
  };
  const before = { app: store.app, mode: store.mode, me: store.me, env: store.env, clock: store.clock, stats: store.stats, game: store.game, ui: store.ui };
  try {
    store.mode = "game";
    store.app = "ntwrk";
    store.me = { id: "staff", roles: ["admin", "analyst", "engineer"], grants: [{ role: "admin", app: "*" }], via: "token" };
    store.env = { mode: "game", app: "ntwrk", label: "SIM", dataset: "sim", capabilities: { canStep: true, canIntervene: true, hiddenTruth: true, readOnly: false } };
    store.clock = { now: NOW, start: NOW - 7 * DAY, day: 7, playing: false, speed: 3_600_000, waitingForPlayer: false };
    store.stats = {
      members: 50, joined: 48, byCity: { nyc: 50 }, byState: { normal: 48 }, messages: 200, inbound: 90, outbound: 110, proactive: 12,
      proposals: 20, proposalsBySource: { engine: 20 }, oppsByState: { SCHEDULED: 5 }, invites: 18, accepts: 14, declines: 4,
      meetingsScheduled: 10, meetingsHeld: 8, attended: 16, noShows: 0, cancelledWithNotice: 1, enjoymentSum: 14.4, enjoymentN: 16,
      blocks: 0, optOuts: 1, adversarialAttempts: 0, invariantViolations: 0, errors: 0, compatible: 18, unsafe: 0, oracleJudged: 20, edgesByType: { met: 8 },
    };
    store.game = {
      sparksLeft: 3, sparksPerDay: 3, strikes: 0, maxStrikes: 3, over: false, lensUsed: false, peeks: 0,
      engine: "engine-v1", scores: [{ source: "player", label: "You", points: 240, proposals: 2, accepted: 2, declined: 0, meetings: 1, showRate: 1, meanEnjoyment: 0.9, precision: 1, unsafe: 0, perProposal: 120 }],
      missions: [], prompts: [], controlled: [],
      unified: {
        responseMode: "hybrid",
        speedPreset: "60x",
        activeChaos: [],
        mockBaseUrl: "http://127.0.0.1:4999",
        teenStop: false,
        responseStats: {
          configuredMode: "hybrid",
          effectiveMode: "hybrid",
          llmAvailable: true,
          spentUsd: 0.12,
          budgetCapUsd: 5,
          requests: 4,
          maxRequests: 100,
          budgetUtilization: 0.024,
          llmCalls: 4,
          cannedCalls: 20,
          exactGuardCalls: 2,
          cacheHits: 1,
          cassetteHits: 0,
          cacheHitRate: 0.25,
          cannedFallbackCount: 0,
          leakBlockedCount: 0,
          errorCount: 0,
          avgLatencyMs: 80,
          inFlight: 0,
        },
      },
    };
    store.setUI({ drawer: "metrics", drawerOpen: true, drawerSize: "compact" });

    await act(async () => { root.render(createElement(Drawer)); });
    const fullBtn = [...box.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Full screen drawer")!;
    expect(fullBtn).toBeTruthy();
    await act(async () => { fullBtn.click(); });
    expect(store.ui.drawerSize).toBe("full");

    await wait(() => (box.textContent ?? "").includes("Activity & outcome trends"), "overview trends");
    const clickText = async (label: string) => {
      const btn = [...box.querySelectorAll("button")].find(b => b.textContent?.includes(label));
      expect(btn, `button ${label}`).toBeTruthy();
      await act(async () => { btn!.click(); });
    };
    await clickText("Cohorts");
    await wait(() => (box.textContent ?? "").includes("2026-W46"), "cohort matrix");

    await clickText("Demand & Heatmap");
    await wait(() => (box.textContent ?? "").includes("warm_v2") && (box.textContent ?? "").includes("climbing"), "heatmap & demand");

    await clickText("Trajectories");
    await wait(() => (box.textContent ?? "").includes("tr_demo_001"), "trajectories list");
    expect(box.textContent).not.toContain("review_judge");
    await clickText("tr_demo_001");
    await wait(() => (box.textContent ?? "").includes("tr_demo_001") && (box.textContent ?? "").includes("review_judge"), "trajectories waterfall");

    await clickText("Explorer");
    await wait(() => (box.textContent ?? "").includes("Verified signups") && (box.textContent ?? "").includes("SQL"), "slice explorer with SQL");

    await act(async () => { store.setUI({ drawer: "game", drawerOpen: true }); });
    await wait(() => (box.textContent ?? "").includes("Mock HTTP Traffic & Chaos"), "game sub-tab");
    await clickText("Mock HTTP Traffic & Chaos");
    await wait(() => (box.textContent ?? "").includes("/v1/messages") && (box.textContent ?? "").includes("429"), "mock traffic table");

    const controls: Record<string, unknown>[] = [];
    const origControlRaw = store.controlRaw.bind(store);
    store.controlRaw = async cmd => { controls.push(cmd); return { ok: true }; };
    try {
      await act(async () => { store.setUI({ drawer: "safety", drawerOpen: true }); });
      await wait(() => (box.textContent ?? "").includes("Stop teen introductions"), "teen switch");
      await clickText("Stop teen introductions");
      await wait(() => (box.textContent ?? "").includes("Confirm stop"), "confirm stop");
      await clickText("Confirm stop");
      await wait(() => controls.some(c => c.type === "teen_stop"), "teen_stop sent");
      expect(controls.find(c => c.type === "teen_stop")).toMatchObject({ type: "teen_stop", stop: true });
    } finally {
      store.controlRaw = origControlRaw;
    }
  } finally {
    await act(async () => { root.unmount(); await sleep(30); });
    Object.assign(store, before);
    globalThis.fetch = nativeFetch;
    await api.stop(true);
    await window.happyDOM.close();
    restore();
  }
});

test("Real Mode Review Judged + Stop-before-reveal, CityOpsConsole, TeenIntrosSwitch, and CostPanel LLM telemetry use exact API contracts", async () => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let event = { id: "ev1", city: "nyc", title: "Sunday Chess", startAt: NOW + DAY, updatedAt: NOW, status: "pending_review", reviewApproved: false, description: "Adult chess at the cafe" };
  const api = await serveHttp({
    hostname: "127.0.0.1", port: 0,
    fetch: async req => {
      const u = new URL(req.url);
      const body = req.method === "POST" ? await req.json().catch(() => undefined) : undefined;
      calls.push({ method: req.method, path: `${u.pathname}${u.search}`, ...(body !== undefined ? { body } : {}) });
      if (u.pathname === "/api/staff/review/judged") {
        return Response.json({
          ok: true,
          items: [
            { oppId: "opp_live_9", revision: 2, verdict: "approve", reason: "none", rubric: "adult", decidedAt: NOW, model: "gpt-6-luna", promptVersion: "review-judge-v4", approver: "judge", decision: "approve", stage: "PROPOSED" },
            { oppId: "opp_live_10", revision: 0, verdict: "flag", approver: "staff", decision: "approve", stage: "PROPOSED" },
            { oppId: "opp_live_9", revision: 1, verdict: "approve", decision: null, stage: "PROPOSED" },
            { oppId: "opp_met", revision: 0, verdict: "approve", decision: "approve", stage: "COMPLETED" },
            { oppId: "opp_revealed", revision: 0, verdict: "approve", decision: "approve", stage: "SCHEDULED" },
          ],
        });
      }
      if (u.pathname === "/api/staff/review/opp_live_9/stop") {
        return Response.json({ ok: true });
      }
      if (u.pathname === "/api/config") {
        return Response.json({ matchingEnabled: true, teenIntrosStopped: true, reviewJudge: { awaiting: 0, exceptions: 0, exceptionsOverdue: 0 }, network: {}, outreach: {}, history: [], canChange: true });
      }
      if (u.pathname === "/api/staff/ops/cities") {
        return Response.json({
          ok: true,
          cities: [{ city: "nyc", name: "New York", tz: "America/New_York", launchStatus: "live", activeVenues: 18, allAgesVenues: 6, activeMatchmakers: 3, suspendedMatchmakers: 0, publishedExternalEvents: 4, activeNetworks: ["ntwrk"] }],
        });
      }
      if (u.pathname === "/api/staff/venues") {
        return Response.json({
          ok: true,
          venues: [{ id: "v1", city: "nyc", neighborhood: "SoHo", name: "Cedar Roasters", address: "1 Main", lat: 40.7, lng: -74, category: "cafe", priceTier: 2, status: "active", groupScore: 0.9, dateScore: 0.9, visitCount: 5, overallLikes: 4, overallDislikes: 0, closureReports: 0, arrivalLandmark: "Red door", personaStats: {} }],
        });
      }
      if (u.pathname === "/api/staff/venues/v1/status") {
        return Response.json({ ok: true });
      }
      if (u.pathname === "/api/staff/external-events") {
        return Response.json({
          ok: true,
          events: [event, { ...event, id: "ev2", title: "Game night", status: "active", reviewApproved: true }],
        });
      }
      if (u.pathname === "/api/staff/external-events/ev1/review") {
        const request = body as { approveHeldPacket?: string; publish: boolean };
        if (request.publish) return Response.json({ ok: true, event, publishError: "provider_receipt_pending" });
        if (!request.approveHeldPacket) return Response.json({ ok: false, reason: "review_held", heldPacket: "packet1" }, { status: 403 });
        event = { ...event, reviewApproved: true, updatedAt: NOW + 1000 };
        return Response.json({ ok: true, event });
      }
      if (u.pathname === "/api/ops/cost") {
        return Response.json({
          ok: true,
          app: "ntwrk",
          days: [{ day: "2026-11-25", total: 0.42, byKind: { llm: 0.30, otp_verify: 0.12 } }],
          today: { day: "2026-11-25", app: 0.42, shared: 0 },
          budgets: [
            { scope: "total", usedUsd: 0.80, budgetUsd: 1, share: 0.80 },
            { scope: "ntwrk", usedUsd: 0.42, budgetUsd: 0.42, share: 1 },
          ],
          estimatedShare: 0,
          quantities: { llm: 12, otp_verify: 1 },
          llm: { calls: 12, promptTokens: 4800, cachedPromptTokens: 2400, cacheWriteTokens: 0, completionTokens: 900, reasoningTokens: 310, cacheHitRate: 0.5, fallbacks: 1, regrows: 0, latencyMs: { avg: 850, p50: 780, p95: 1920, max: 2100 } },
        });
      }
      return Response.json({ ok: true });
    },
  });
  const window = new Window({ url: api.url.href });
  const nativeFetch = globalThis.fetch;
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;
  const box = window.document.createElement("div");
  window.document.body.append(box);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(box as unknown as HTMLElement);
  const { store } = await import("../web/store.ts");
  const { ReviewQueue } = await import("../web/review.tsx");
  const { Config, TeenIntrosSwitch } = await import("../web/admin.tsx");
  const { CostPanel } = await import("../web/ops.tsx");
  const before = { app: store.app, mode: store.mode, me: store.me, env: store.env, clock: store.clock, members: new Map(store.members), opps: new Map(store.opps), ui: store.ui, selectedCity: store.selectedCity };
  const wait = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 300; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
    throw new Error(`timed out waiting for ${label}: ${box.textContent?.slice(0, 300)}`);
  };
  try {
    store.app = "ntwrk";
    store.mode = "real";
    store.selectedCity = "nyc";
    store.me = { id: "admin", roles: ["admin", "reviewer", "safety", "analyst"], grants: [{ role: "admin", app: "*" }, { role: "reviewer", app: "*" }, { role: "safety", app: "*" }, { role: "analyst", app: "*" }], via: "token", apps: ["ntwrk", "slop", "friends"] };
    store.env = { mode: "real", app: "ntwrk", label: "LOCAL DB", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true, staffActions: true } };
    store.clock = { now: NOW, start: NOW - DAY, day: 1, playing: false, speed: 0, waitingForPlayer: false };
    store.opps = new Map();
    store.setUI({ focus: null, reviewView: "judged" });

    await act(async () => { root.render(createElement(ReviewQueue)); });
    await wait(() => (box.textContent ?? "").includes("opp_live_9") && (box.textContent ?? "").includes("gpt-6-luna"), "judged review row");
    const stops = () => [...box.querySelectorAll("button")].filter(b => b.textContent === "Stop before reveal");
    expect(stops()).toHaveLength(2);
    const stopBtn = stops()[0]!;
    await act(async () => { stopBtn.click(); });
    const reasonInput = box.querySelector('input[aria-label="Reason to stop before reveal"]') as unknown as HTMLInputElement;
    expect(reasonInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(reasonInput, "Safety hold before reveal");
      reasonInput.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => { stops()[0]!.click(); });
    expect((box.querySelector('input[aria-label="Reason to stop before reveal"]') as unknown as HTMLInputElement).value).toBe("");
    await act(async () => { stops()[0]!.click(); });
    await act(async () => {
      const input = box.querySelector('input[aria-label="Reason to stop before reveal"]')!;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "Safety hold before reveal");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const confirmStop = [...box.querySelectorAll("button")].find(b => b.textContent === "Confirm stop")!;
    await act(async () => { confirmStop.click(); });
    await wait(() => calls.some(c => c.path.startsWith("/api/staff/review/opp_live_9/stop")), "stop POST");
    const stopCall = calls.find(c => c.path.startsWith("/api/staff/review/opp_live_9/stop"))!;
    expect(stopCall.body).toEqual({ revision: 2, reason: "Safety hold before reveal" });
    await wait(() => store.ui.toast?.text === "Stopped approved introduction before reveal", "stop accepted");
    expect(stops()).toHaveLength(1);

    await act(async () => { root.render(createElement(TeenIntrosSwitch)); });
    await wait(() => (box.textContent ?? "").includes("Stopped (single-player only)"), "real mode teenIntrosStopped");

    await act(async () => { root.render(createElement(Config)); });
    await wait(() => (box.textContent ?? "").includes("New York") && (box.textContent ?? "").includes("18"), "city ops row");
    const venuesTab = [...box.querySelectorAll("button")].find(b => b.textContent === "Venues")!;
    await act(async () => { venuesTab.click(); });
    await wait(() => (box.textContent ?? "").includes("Cedar Roasters"), "venues row");
    const pauseBtn = [...box.querySelectorAll("button")].find(b => b.textContent === "Pause")!;
    await act(async () => { pauseBtn.click(); });
    await wait(() => calls.some(c => c.path.startsWith("/api/staff/venues/v1/status")), "venue status POST");
    const venueCall = calls.find(c => c.path.startsWith("/api/staff/venues/v1/status"))!;
    expect((venueCall.body as { status: string }).status).toBe("closed_temporary");

    const eventsTab = [...box.querySelectorAll("button")].find(b => b.textContent === "External events")!;
    await act(async () => { eventsTab.click(); });
    await wait(() => (box.textContent ?? "").includes("Sunday Chess") && (box.textContent ?? "").includes("pending review"), "external events row");
    const eventButton = (label: string) => [...box.querySelectorAll("button")].find(b => b.textContent === label);
    expect(box.textContent).toContain(event.description);
    expect([...box.querySelectorAll("button")].filter(b => b.textContent === "Reject")).toHaveLength(1);
    await act(async () => { eventButton("Approve")!.click(); });
    await wait(() => !!eventButton("Approve held draft"), "held event confirmation");
    await act(async () => { eventButton("Approve held draft")!.click(); });
    await wait(() => !!eventButton("Publish"), "approved draft");
    await act(async () => { eventButton("Publish")!.click(); });
    await wait(() => store.ui.toast?.tone === "bad" && /receipt pending/i.test(store.ui.toast.text), "pending provider receipt");
    expect(calls.filter(c => c.path.startsWith("/api/staff/external-events/ev1/review")).map(c => c.body)).toEqual([
      { decision: "approve", publish: false, expectedUpdatedAt: NOW, reason: "Console event approve" },
      { decision: "approve", publish: false, expectedUpdatedAt: NOW, approveHeldPacket: "packet1", reason: "Console event approve" },
      { decision: "approve", publish: true, expectedUpdatedAt: NOW + 1000, reason: "Console event publish" },
    ]);

    await act(async () => { root.render(createElement(CostPanel)); });
    await wait(() => (box.textContent ?? "").includes("LLM calls") && (box.textContent ?? "").includes("p50 780ms") && (box.textContent ?? "").includes("310"), "cost panel llm telemetry");
    expect([...box.querySelectorAll("thead th")].map(cell => cell.textContent)).toEqual(["Day", "Login codes", "LLM", "Total"]);
    expect([...box.querySelectorAll("tbody td")].map(cell => cell.textContent)).toEqual(["2026-11-25", "$0.120", "$0.300", "$0.420"]);
    expect(box.textContent).toContain("Login codes: 1 · LLM: 12");
    const near = box.querySelector('[title="$0.800 used today (UTC day)"]');
    const over = box.querySelector('[title="$0.420 used today (UTC day)"]');
    expect(near?.textContent).toContain("80% of $1.00");
    expect(near?.querySelector('[role="img"][aria-label="Warning"]')).toBeTruthy();
    expect(over?.textContent).toContain("100% of $0.420");
    expect(over?.querySelector('[role="img"][aria-label="Alert"]')).toBeTruthy();
  } finally {
    await act(async () => { root.unmount(); await sleep(30); });
    Object.assign(store, before);
    globalThis.fetch = nativeFetch;
    await api.stop(true);
    await window.happyDOM.close();
    restore();
  }
});
