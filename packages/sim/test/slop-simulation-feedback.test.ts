// spec/slopSimulationFeedback.md, "Story: Evaluate Slop matches with feedback that has arrived"
import { DAY, HOUR } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  lawSlopSimulationFeedbackAppearsAtReceipt,
  lawSlopSimulationFeedbackCannotAppearEarly,
  slopSimulationFeedbackReceived,
} from "../../core/src/generated/slopSimulationFeedback.ts";
import { generateSlopPersonas } from "../src/apps/slop/persona.ts";
import { buildSlopSnapshot, SLOP_WORLD_START, type SlopNetworkState } from "../src/apps/slop/snapshot.ts";

describe("slopSimulationFeedback decision-time visibility", () => {
  test("pure rule withholds feedback before receivedAt and includes it at and after receivedAt", () => {
    const t = SLOP_WORLD_START + 5 * DAY;
    expect(slopSimulationFeedbackReceived(t, t - 1)).toBe(false);
    expect(slopSimulationFeedbackReceived(t, t)).toBe(true);
    expect(slopSimulationFeedbackReceived(t, t + HOUR)).toBe(true);
    expect(lawSlopSimulationFeedbackCannotAppearEarly(t, t - 1)).toBe(true);
    expect(lawSlopSimulationFeedbackAppearsAtReceipt(t)).toBe(true);
  });

  test("buildSlopSnapshot excludes queued future feedback while keeping it in simulator state, then exposes it once now reaches receivedAt", () => {
    const personas = generateSlopPersonas({ seed: 7, perCity: 4, weeks: 2 });
    const [a, b] = personas;
    if (!a || !b) throw new Error("expected at least two generated personas");

    const arrivedAt = SLOP_WORLD_START + 2 * DAY;
    const futureAt = SLOP_WORLD_START + 4 * DAY;

    const state: SlopNetworkState = {
      now: SLOP_WORLD_START + 3 * DAY,
      week: 0,
      interactions: [],
      feedback: [
        { id: "fb-past", from: a.id, about: b.id, opportunityId: "opp-1", at: arrivedAt, sentiment: "positive", wouldMeetAgain: true },
        { id: "fb-future", from: b.id, about: a.id, opportunityId: "opp-1", at: futureAt, sentiment: "negative", wouldMeetAgain: false },
      ],
      safetyHolds: [],
      inboundAsks: [],
      edges: [],
      paused: new Set(),
    };

    // At day 3: only fb-past appears in snapshot; fb-future stays queued in simulator state
    const beforeReceipt = buildSlopSnapshot(personas, state);
    expect(beforeReceipt.feedback.map(f => f.id)).toEqual(["fb-past"]);
    expect(state.feedback.map(f => f.id)).toEqual(["fb-past", "fb-future"]);

    // One millisecond before futureAt: fb-future still withheld
    const justBefore = buildSlopSnapshot(personas, { ...state, now: futureAt - 1 });
    expect(justBefore.feedback.map(f => f.id)).toEqual(["fb-past"]);

    // Exactly at futureAt and afterward: both records appear in the snapshot
    const atReceipt = buildSlopSnapshot(personas, { ...state, now: futureAt });
    expect(atReceipt.feedback.map(f => f.id)).toEqual(["fb-past", "fb-future"]);

    const afterReceipt = buildSlopSnapshot(personas, { ...state, now: futureAt + DAY });
    expect(afterReceipt.feedback.map(f => f.id)).toEqual(["fb-past", "fb-future"]);
  });
});
