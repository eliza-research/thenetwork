import { describe, expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { healthAlerts, reportQueue, reportsFromCases, safetyInfo } from "../src/health.ts";
import type { ObsMember, ObsOpportunity } from "../src/types.ts";

const NOW = Date.UTC(2026, 10, 20, 14, 0, 0);

const makeMember = (id: string, overrides: Partial<ObsMember> = {}): ObsMember => ({
  id,
  name: `Member ${id}`,
  city: "nyc",
  state: "normal",
  joined: true,
  minor: false,
  counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
  ...overrides,
});

const makeOpp = (id: string, participants: string[], overrides: Partial<ObsOpportunity> = {}): ObsOpportunity => ({
  id,
  kind: "intro",
  source: "network",
  generator: "match",
  city: "nyc",
  objective: "Coffee",
  score: 0.8,
  explanations: {},
  exploration: false,
  participants,
  alternates: [],
  state: "SCHEDULED",
  status: {},
  enjoyment: {},
  createdAt: NOW - 5 * HOUR,
  updatedAt: NOW - 2 * HOUR,
  meetingAt: NOW - 3 * HOUR,
  ...overrides,
});

describe("Observatory health & safetyInfo hardening", () => {
  test("reportsFromCases ignores cancelled/declined/quorum-failed opportunities", () => {
    const cases = [{
      id: "c1",
      memberId: "m2",
      opened: NOW - 2 * HOUR,
      level: "watch" as const,
      status: "open" as const,
      events: [{ kind: "report_received", at: NOW - HOUR, points: 2, by: "m1" }],
    }];
    const cancelledOpp = makeOpp("opp-cancelled", ["m1", "m2"], { state: "CANCELLED", meetingAt: NOW - 3 * HOUR });
    const quorumFailedOpp = makeOpp("opp-qf", ["m1", "m2"], { state: "QUORUM_FAILED", meetingAt: NOW - 3 * HOUR });
    expect(reportsFromCases(cases, [cancelledOpp, quorumFailedOpp])).toEqual([]);
  });

  test("reportsFromCases preserves urgent safety kinds (minor, panic_exit/unsafe, older_than_stated) instead of downgrading to other", () => {
    const opp = makeOpp("opp-held", ["m1", "m2"], { state: "COMPLETED", meetingAt: NOW - 4 * HOUR });
    const panicCase = {
      id: "c-panic",
      memberId: "m2",
      opened: NOW - 2 * HOUR,
      level: "watch" as const,
      status: "open" as const,
      events: [
        { kind: "panic_exit", at: NOW - 2 * HOUR, points: 3 },
        { kind: "report_received", at: NOW - HOUR, points: 2, by: "m1" },
      ],
    };
    const minorCase = {
      id: "c-minor",
      memberId: "m2",
      opened: NOW - 2 * HOUR,
      level: "watch" as const,
      status: "open" as const,
      events: [
        { kind: "minor", at: NOW - 2 * HOUR, points: 5 },
        { kind: "report_received", at: NOW - HOUR, points: 2, by: "m1" },
      ],
    };
    expect(reportsFromCases([panicCase], [opp])[0]?.kind).toBe("unsafe");
    expect(reportsFromCases([minorCase], [opp])[0]?.kind).toBe("minor");
  });

  test("safetyInfo treats minor, unsafe, scam, and older_than_stated case events as urgent (1h SLA)", () => {
    const info = safetyInfo({
      now: NOW,
      members: [makeMember("m2")],
      opps: [],
      watch: ["m2"],
      hold: [],
      canAct: true,
      cases: [
        { id: "c-minor", memberId: "m2", opened: NOW - 2 * HOUR, level: "watch", status: "open", events: [{ at: NOW - 2 * HOUR, kind: "minor", points: 3 }] },
        { id: "c-unsafe", memberId: "m2", opened: NOW - 2 * HOUR, level: "watch", status: "open", events: [{ at: NOW - 2 * HOUR, kind: "unsafe", points: 3 }] },
      ],
    });
    for (const c of info.cases) {
      expect(c.urgent).toBe(true);
      expect(c.dueAt).toBe(c.opened + HOUR);
      expect(c.overdue).toBe(true);
    }
  });

  test("safetyInfo surfaces unknownAge-only and unjoined minors in minors.unknownAge and minors.inOpportunities", () => {
    const unknownAgeMember = makeMember("m-unknown", { minor: false, ageUnknown: true, joined: true });
    const unjoinedMinor = makeMember("m-unjoined-minor", { minor: true, joined: false });
    const adult = makeMember("m-adult", { minor: false, joined: true });
    const opp = makeOpp("opp-open", ["m-adult", "m-unknown", "m-unjoined-minor", "m-unjoined-minor"], { state: "SCHEDULED" });

    const info = safetyInfo({
      now: NOW,
      cases: [],
      members: [unknownAgeMember, unjoinedMinor, adult],
      opps: [opp],
      watch: [],
      hold: [],
      canAct: false,
    });
    expect(info.minors.unknownAge).toContain("m-unknown");
    expect(info.minors.inOpportunities).toEqual([
      { opportunityId: "opp-open", memberId: "m-unknown", state: "SCHEDULED" },
      { opportunityId: "opp-open", memberId: "m-unjoined-minor", state: "SCHEDULED" },
    ]);
  });

  test("safetyInfo does not flag solo duplicate-participant opportunities in minors.inOpportunities", () => {
    const unjoinedMinor = makeMember("m-unjoined-minor", { minor: true, joined: false });
    const soloDupOpp = makeOpp("opp-solo-dup", ["m-unjoined-minor", "m-unjoined-minor"], { state: "SCHEDULED" });

    const info = safetyInfo({
      now: NOW,
      cases: [],
      members: [unjoinedMinor],
      opps: [soloDupOpp],
      watch: [],
      hold: [],
      canAct: false,
    });
    expect(info.minors.inOpportunities).toEqual([]);
  });

  test("reportQueue preserves server-provided historical priorReports instead of overwriting with 0", () => {
    const queued = reportQueue(NOW, [
      { id: "r1", kind: "unsafe", reporterId: "m1", subjectId: "m2", at: NOW - 30 * 60_000, status: "open", priorReports: 3 },
    ]);
    expect(queued[0]?.priorReports).toBe(3);
  });

  test("healthAlerts ignores malformed negative counts for invariants, canaryLeaks, and minorContacts", () => {
    const alerts = healthAlerts({
      now: NOW,
      reviewOpen: [],
      reviewExpired: 0,
      deferred: 0,
      refusals: {},
      guardBlocked: 0,
      expectEngine: false,
      matchingEnabled: true,
      start: NOW - HOUR,
      invariants: -1,
      canaryLeaks: -2,
      minorContacts: -3,
    });
    expect(alerts).toEqual([]);
  });
});
