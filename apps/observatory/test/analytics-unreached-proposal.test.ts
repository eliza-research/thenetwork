import { describe, expect, it } from "vitest";
import { DAY } from "@thenetwork/core";
import { buildAnalyticsEngineFromState } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

const T = Date.UTC(2026, 11, 8, 3, 0, 0);

function member(id: string) {
  return {
    id,
    city: "nyc",
    joined: true,
    joinedAt: T - 40 * DAY,
    minor: false,
    state: "active",
    counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
  };
}

function opp(id: string, createdAt: number, state: string, review?: Record<string, unknown>) {
  return {
    id,
    kind: "intro",
    source: "network",
    generator: "test",
    city: "nyc",
    objective: "meet",
    score: 1,
    explanations: {},
    exploration: false,
    participants: ["m1", "m2"],
    alternates: [],
    state,
    status: { m1: "pending", m2: "pending" },
    enjoyment: {},
    createdAt,
    updatedAt: createdAt,
    ...(review ? { review } : {}),
  };
}

function stateWith(opportunities: unknown[]): ObsState {
  return {
    clock: { now: T, start: T - 40 * DAY },
    members: [member("m1"), member("m2")],
    opportunities,
    feed: [],
    stats: {},
    requests: [],
  } as unknown as ObsState;
}

function proposalCount(opportunities: unknown[]): number {
  const { engine } = buildAnalyticsEngineFromState(stateWith(opportunities), "ntwrk", { nowMs: T });
  const funnel = engine.computeFunnel({ appId: "ntwrk" });
  return funnel.steps.find(s => s.stage === "first_proposal")?.count ?? -1;
}

describe("analytics proposals that never reached a member", () => {
  it("does not count in-review, rejected, expired, or invalidated opportunities as proposals", () => {
    const unreached = [
      opp("o-review", T - 10 * DAY, "IN_REVIEW", { queuedAt: T - 10 * DAY, deadline: T - 9 * DAY }),
      opp("o-reject", T - 9 * DAY, "SKIPPED", { queuedAt: T - 9 * DAY, deadline: T - 8 * DAY, decision: "reject", decidedAt: T - 9 * DAY }),
      opp("o-expired", T - 8 * DAY, "SKIPPED", { queuedAt: T - 8 * DAY, deadline: T - 7 * DAY, decision: "expired", decidedAt: T - 7 * DAY }),
      opp("o-invalidated", T - 7 * DAY, "SKIPPED", {
        queuedAt: T - 7 * DAY,
        deadline: T - 6 * DAY,
        decision: "approve",
        decidedAt: T - 7 * DAY,
        invalidated: "busy_elsewhere",
      }),
    ];
    expect(proposalCount(unreached)).toBe(0);
  });

  it("does not count SKIPPED opportunities that were never sent", () => {
    // The projector marks never-sent opportunities SKIPPED: re-rolled in
    // review with no alternate (no review decision), approved then stopped
    // on the re-check (decision approve, no invalidated marker), and generic
    // not-sent terminals. None of them reached a member.
    const skipped = [
      opp("o-rerolled", T - 6 * DAY, "SKIPPED", { queuedAt: T - 6 * DAY, deadline: T - 5 * DAY }),
      opp("o-stopped", T - 5 * DAY, "SKIPPED", {
        queuedAt: T - 6 * DAY,
        deadline: T - 5 * DAY,
        decision: "approve",
        decidedAt: T - 5 * DAY,
      }),
      opp("o-not-sent", T - 4 * DAY, "SKIPPED"),
    ];
    expect(proposalCount(skipped)).toBe(0);
  });

  it("still counts an opportunity that reached its participants", () => {
    const reached = opp("o-sent", T - 5 * DAY, "PROPOSED", {
      queuedAt: T - 6 * DAY,
      deadline: T - 5 * DAY,
      decision: "approve",
      decidedAt: T - 5 * DAY,
    });
    expect(proposalCount([reached])).toBe(2);
  });
});
