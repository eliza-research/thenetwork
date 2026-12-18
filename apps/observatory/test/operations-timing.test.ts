// spec/operationsTiming.md, "Story: See which work needs attention"
import { describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import {
  matcherHeartbeatMillis,
  millisPerHour,
  missedMatcherHeartbeat,
  nearReviewDeadline,
  safetyDueAt,
  safetyOverdue,
  waitExceedsSla,
} from "../../../packages/core/src/generated/operationsTiming.ts";
import { appHealth, healthAlerts, reportQueue, safetyInfo, type AlertInput } from "../src/health.ts";
import type { ObsMember, ObsOpportunity, ObsState } from "../src/types.ts";

const NOW = Date.UTC(2026, 10, 20, 14, 0, 0);

function baseAlertInput(overrides: Partial<AlertInput> = {}): AlertInput {
  return {
    now: NOW,
    reviewOpen: [],
    reviewExpired: 0,
    deferred: 0,
    refusals: {},
    guardBlocked: 0,
    expectEngine: true,
    matchingEnabled: true,
    start: NOW - 10 * HOUR,
    invariants: 0,
    canaryLeaks: 0,
    minorContacts: 0,
    ...overrides,
  };
}

describe("operations timing: reviews, safety queues, and matcher heartbeat", () => {
  test("open reviews alert as overdue at deadline, near within 1 hour before deadline, and SLA-late past the app SLA", () => {
    expect(millisPerHour).toBe(HOUR);
    expect(nearReviewDeadline(NOW, NOW)).toBe(false);
    expect(nearReviewDeadline(NOW, NOW + 1)).toBe(true);
    expect(nearReviewDeadline(NOW, NOW + HOUR)).toBe(true);
    expect(nearReviewDeadline(NOW, NOW + HOUR + 1)).toBe(false);
    expect(waitExceedsSla(NOW, NOW - 4 * HOUR, 4 * HOUR)).toBe(false);
    expect(waitExceedsSla(NOW, NOW - 4 * HOUR - 1, 4 * HOUR)).toBe(true);

    const alerts = healthAlerts(baseAlertInput({
      sla: { app: "love", hours: 4 },
      reviewOpen: [
        { deadline: NOW, queuedAt: NOW - 12 * HOUR }, // overdue at exact deadline (not near)
        { deadline: NOW - 10 * MINUTE, queuedAt: NOW - 12 * HOUR }, // overdue past deadline
        { deadline: NOW + HOUR, queuedAt: NOW - 5 * HOUR }, // near (1h ahead) + past 4h app SLA
        { deadline: NOW + 30 * MINUTE, queuedAt: NOW - 2 * HOUR }, // near (30m ahead), within app SLA
        { deadline: NOW + 2 * HOUR, queuedAt: NOW - 6 * HOUR }, // not near, past 4h app SLA
        { deadline: NOW + 5 * HOUR, queuedAt: NOW - HOUR }, // healthy
      ],
    }));

    const byKey = new Map(alerts.map(a => [a.key, a]));
    expect(byKey.get("review_overdue")).toMatchObject({ level: "bad", count: 2 });
    expect(byKey.get("review_near_sla")).toMatchObject({ level: "warn", count: 2 });
    expect(byKey.get("review_app_sla")).toMatchObject({ level: "bad", count: 2 });
    expect(byKey.get("review_queue")).toMatchObject({ level: "info", count: 6 });

    // appHealth counts open items waiting past the app SLA plus expired items.
    const makeOpp = (id: string, queuedAt: number): ObsOpportunity => ({
      id,
      kind: "intro",
      source: "network",
      generator: "match",
      city: "nyc",
      objective: "Meet for coffee",
      score: 0.8,
      explanations: {},
      exploration: false,
      participants: ["m1", "m2"],
      alternates: [],
      state: "IN_REVIEW",
      status: {},
      enjoyment: {},
      createdAt: queuedAt,
      updatedAt: queuedAt,
      review: { queuedAt, deadline: queuedAt + 12 * HOUR, exceptionReason: "other_concern" },
    });
    const state: ObsState = {
      version: 1,
      env: { mode: "real", app: "love", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true } },
      clock: { now: NOW, start: NOW - DAY, day: 1, playing: false, speed: 0, waitingForPlayer: false },
      members: [],
      edges: [],
      opportunities: [makeOpp("late-1", NOW - 4 * HOUR - 1), makeOpp("ok-1", NOW - 4 * HOUR)],
      feed: [],
      engineRuns: [],
      stats: {
        members: 0, joined: 0, byCity: {}, byState: {},
        messages: 0, inbound: 0, outbound: 0, proactive: 0,
        proposals: 0, proposalsBySource: {}, oppsByState: { IN_REVIEW: 2 },
        invites: 0, accepts: 0, declines: 0,
        meetingsScheduled: 0, meetingsHeld: 0, attended: 0, noShows: 0, cancelledWithNotice: 0,
        enjoymentSum: 0, enjoymentN: 0,
        blocks: 0, optOuts: 0, adversarialAttempts: 0, invariantViolations: 0, errors: 0,
        compatible: 0, unsafe: 0, oracleJudged: 0,
        edgesByType: {},
        alerts: healthAlerts(baseAlertInput({ reviewExpired: 2 })),
      },
    };
    expect(appHealth("love", state, 4)).toMatchObject({ reviewBacklog: 2, slaMisses: 3, slaHours: 4, worst: "bad" });
  });

  test("the all-apps line counts the same held review items as the app's Overview", () => {
    // spec/models/review_desk.md: the review queue shows only items the judge held for staff.
    // An item that still waits for the judge has no exception reason and is not staff work.
    const reviewOpp = (id: string, queuedAt: number, held: boolean): ObsOpportunity => ({
      id, kind: "intro", source: "network", generator: "match", city: "nyc", objective: "Meet for coffee", score: 0.8,
      explanations: {}, exploration: false, participants: ["m1", "m2"], alternates: [], state: "IN_REVIEW", status: {}, enjoyment: {},
      createdAt: queuedAt, updatedAt: queuedAt,
      review: { queuedAt, deadline: queuedAt + 12 * HOUR, ...(held ? { exceptionReason: "other_concern" } : {}) },
    });
    const opportunities = [
      reviewOpp("held-late", NOW - 5 * HOUR, true),
      reviewOpp("held-fresh", NOW - HOUR, true),
      reviewOpp("judge-late", NOW - 5 * HOUR, false),
      reviewOpp("judge-fresh", NOW - HOUR, false),
    ];
    // The Overview alerts get only the held items (sources/real.ts; Network.reviewQueue in game mode).
    const alerts = healthAlerts(baseAlertInput({
      sla: { app: "slop", hours: 4 },
      reviewOpen: opportunities.filter(o => o.review?.exceptionReason).map(o => ({ deadline: o.review!.deadline, queuedAt: o.review!.queuedAt })),
    }));
    const byKey = new Map(alerts.map(a => [a.key, a]));
    expect(byKey.get("review_queue")).toMatchObject({ count: 2 });
    expect(byKey.get("review_app_sla")).toMatchObject({ count: 1 });
    const state = {
      version: 1,
      env: { mode: "real", app: "slop", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true } },
      clock: { now: NOW, start: NOW - DAY, day: 1, playing: false, speed: 0, waitingForPlayer: false },
      members: [], edges: [], opportunities, feed: [], engineRuns: [],
      stats: { alerts },
    } as unknown as ObsState;
    expect(appHealth("slop", state, 4)).toMatchObject({ reviewBacklog: 2, slaMisses: 1 });
  });

  test("urgent safety reports and cases are due in 1 hour, others in 24 hours, and only outstanding items become overdue", () => {
    expect(safetyDueAt(NOW, true)).toBe(NOW + HOUR);
    expect(safetyDueAt(NOW, false)).toBe(NOW + 24 * HOUR);
    expect(safetyOverdue(NOW + HOUR, NOW + HOUR, true)).toBe(false);
    expect(safetyOverdue(NOW + HOUR + 1, NOW + HOUR, true)).toBe(true);
    expect(safetyOverdue(NOW + 10 * HOUR, NOW + HOUR, false)).toBe(false);

    const reports = reportQueue(NOW, [
      { id: "r-urgent-overdue", kind: "harassment", reporterId: "m1", subjectId: "m2", at: NOW - HOUR - 1, status: "open" },
      { id: "r-urgent-due", kind: "unsafe", reporterId: "m1", subjectId: "m3", at: NOW - HOUR, status: "open" },
      { id: "r-normal-overdue", kind: "other", reporterId: "m1", subjectId: "m4", at: NOW - 24 * HOUR - 1, status: "open" },
      { id: "r-normal-fresh", kind: "other", reporterId: "m1", subjectId: "m5", at: NOW - 24 * HOUR, status: "open" },
      { id: "r-closed-urgent", kind: "harassment", reporterId: "m1", subjectId: "m6", at: NOW - 48 * HOUR, status: "dismissed" },
    ]);
    const reportById = new Map(reports.map(r => [r.id, r]));
    expect(reportById.get("r-urgent-overdue")).toMatchObject({ urgent: true, dueAt: NOW - 1, overdue: true });
    expect(reportById.get("r-urgent-due")).toMatchObject({ urgent: true, dueAt: NOW, overdue: false });
    expect(reportById.get("r-normal-overdue")).toMatchObject({ urgent: false, dueAt: NOW - 1, overdue: true });
    expect(reportById.get("r-normal-fresh")).toMatchObject({ urgent: false, dueAt: NOW, overdue: false });
    expect(reportById.get("r-closed-urgent")).toMatchObject({ urgent: true, overdue: false });

    const members: ObsMember[] = ["m2", "m3", "m4", "m5"].map(id => ({
      id,
      name: `Member ${id}`,
      city: "nyc",
      state: "normal",
      joined: true,
      minor: false,
      counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
    }));
    const info = safetyInfo({
      now: NOW,
      members,
      opps: [],
      watch: ["m3"],
      hold: ["m2"],
      canAct: true,
      cases: [
        { id: "c-held-overdue", memberId: "m2", level: "hold", status: "held", opened: NOW - HOUR - 1, events: [] },
        { id: "c-watch-fresh", memberId: "m3", level: "watch", status: "open", opened: NOW - 24 * HOUR, events: [] },
        { id: "c-watch-overdue", memberId: "m4", level: "watch", status: "open", opened: NOW - 24 * HOUR - 1, events: [] },
        { id: "c-closed-hold", memberId: "m5", level: "hold", status: "closed", opened: NOW - 48 * HOUR, closedAt: NOW - HOUR, events: [] },
      ],
    });
    const caseById = new Map(info.cases.map(c => [c.id, c]));
    expect(caseById.get("c-held-overdue")).toMatchObject({ urgent: true, dueAt: NOW - 1, overdue: true });
    expect(caseById.get("c-watch-fresh")).toMatchObject({ urgent: false, dueAt: NOW, overdue: false });
    expect(caseById.get("c-watch-overdue")).toMatchObject({ urgent: false, dueAt: NOW - 1, overdue: true });
    expect(caseById.get("c-closed-hold")).toMatchObject({ urgent: true, overdue: false });
  });

  test("matcher heartbeat alerts strictly after 26 hours from last run or data start when matching is enabled", () => {
    expect(matcherHeartbeatMillis).toBe(26 * HOUR);
    expect(missedMatcherHeartbeat(NOW, NOW - 26 * HOUR)).toBe(false);
    expect(missedMatcherHeartbeat(NOW, NOW - 26 * HOUR - 1)).toBe(true);

    // At exactly 26 hours since last run: quiet.
    expect(healthAlerts(baseAlertInput({ lastEngineRun: NOW - 26 * HOUR })).find(a => a.key === "matcher_heartbeat")).toBeUndefined();
    // 1 ms past 26 hours since last run: bad alert.
    expect(healthAlerts(baseAlertInput({ lastEngineRun: NOW - 26 * HOUR - 1 })).find(a => a.key === "matcher_heartbeat"))
      .toMatchObject({ level: "bad", key: "matcher_heartbeat" });
    // No run yet: measure from data start (quiet at 26h, bad after 26h).
    expect(healthAlerts(baseAlertInput({ lastEngineRun: undefined, start: NOW - 26 * HOUR })).find(a => a.key === "matcher_heartbeat")).toBeUndefined();
    expect(healthAlerts(baseAlertInput({ lastEngineRun: undefined, start: NOW - 26 * HOUR - 1 })).find(a => a.key === "matcher_heartbeat"))
      .toMatchObject({ level: "bad", key: "matcher_heartbeat", text: "No engine run yet" });
    // Matching disabled or locked: info matching_off instead of bad matcher_heartbeat.
    expect(healthAlerts(baseAlertInput({ matchingEnabled: false, lastEngineRun: NOW - 48 * HOUR })).map(a => a.key)).toEqual(["matching_off"]);
    expect(healthAlerts(baseAlertInput({ matchingLocked: true, lastEngineRun: NOW - 48 * HOUR })).map(a => a.key)).toEqual(["matching_off"]);
  });
});
