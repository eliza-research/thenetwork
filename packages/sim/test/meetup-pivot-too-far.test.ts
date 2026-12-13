import { describe, expect, it } from "vitest";
import { runMeetupWorld } from "../src/apps/meetup/world.ts";

// A "too_far" pivot only counts as an orthogonal fit when the new venue is
// actually no farther than the venue that was rejected for being too far.
// The old check compared travel minutes against the rejected venue's
// walk-in group capacity (a headcount, 4-15) plus 25, so almost any pivot
// passed: on the pinned seed 13 run every one of the 22 pivot flows was
// counted accepted. With the fix, flows whose pivot stays too far are no
// longer counted accepted on that arm (18 of 22 on seed 13), while the
// acceptance gate (>= 0.70) and the pivot bound (<= 3) still hold.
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
