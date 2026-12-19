import { describe, expect, it } from "vitest";
import { runMeetupWorld } from "../src/apps/meetup/world.ts";

describe("meetup pivot too_far acceptance", () => {
  it("does not accept a pivot that is no closer than the rejected venue", async () => {
    const run = await runMeetupWorld({ seed: 13, weeks: 4, arm: "meetup" });
    const { pivotFlowsAttempted, pivotFlowsAccepted, maxPivotsObserved } = run.counts;
    expect(pivotFlowsAttempted).toBeGreaterThan(0);
    expect(pivotFlowsAccepted).toBeLessThan(pivotFlowsAttempted);
    expect(pivotFlowsAccepted / pivotFlowsAttempted).toBeGreaterThanOrEqual(0.7);
    expect(maxPivotsObserved).toBeLessThanOrEqual(3);
  });
});
