// spec/loveSimulationFeedback.md, "Story: Evaluate Love matches with feedback that has arrived"
import { DAY, HOUR } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  lawLoveSimulationFeedbackAppearsAtReceipt,
  lawLoveSimulationFeedbackCannotAppearEarly,
  loveSimulationFeedbackReceived,
} from "../../core/src/generated/loveSimulationFeedback.ts";
import { generateLovePersonas } from "../src/apps/love/persona.ts";
import { buildLoveSnapshot, LOVE_WORLD_START, type LoveNetworkState } from "../src/apps/love/snapshot.ts";

describe("loveSimulationFeedback decision-time visibility", () => {
  test("pure rule withholds feedback before receivedAt and includes it at and after receivedAt", () => {
    const t = LOVE_WORLD_START + 5 * DAY;
    expect(loveSimulationFeedbackReceived(t, t - 1)).toBe(false);
    expect(loveSimulationFeedbackReceived(t, t)).toBe(true);
    expect(loveSimulationFeedbackReceived(t, t + HOUR)).toBe(true);
    expect(lawLoveSimulationFeedbackCannotAppearEarly(t, t - 1)).toBe(true);
    expect(lawLoveSimulationFeedbackAppearsAtReceipt(t)).toBe(true);
  });

  test("buildLoveSnapshot excludes queued future feedback while keeping it in simulator state, then exposes it once now reaches receivedAt", () => {
    const personas = generateLovePersonas({ seed: 7, perCity: 4, weeks: 2 });
    const [a, b] = personas;
    if (!a || !b) throw new Error("expected at least two generated personas");

    const arrivedAt = LOVE_WORLD_START + 2 * DAY;
    const futureAt = LOVE_WORLD_START + 4 * DAY;

    const state: LoveNetworkState = {
      now: LOVE_WORLD_START + 3 * DAY,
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
    const beforeReceipt = buildLoveSnapshot(personas, state);
    expect(beforeReceipt.feedback.map(f => f.id)).toEqual(["fb-past"]);
    expect(state.feedback.map(f => f.id)).toEqual(["fb-past", "fb-future"]);

    // One millisecond before futureAt: fb-future still withheld
    const justBefore = buildLoveSnapshot(personas, { ...state, now: futureAt - 1 });
    expect(justBefore.feedback.map(f => f.id)).toEqual(["fb-past"]);

    // Exactly at futureAt and afterward: both records appear in the snapshot
    const atReceipt = buildLoveSnapshot(personas, { ...state, now: futureAt });
    expect(atReceipt.feedback.map(f => f.id)).toEqual(["fb-past", "fb-future"]);

    const afterReceipt = buildLoveSnapshot(personas, { ...state, now: futureAt + DAY });
    expect(afterReceipt.feedback.map(f => f.id)).toEqual(["fb-past", "fb-future"]);
  });
});
