import { describe, expect, test } from "vitest";
import { fairnessOf } from "../harness/experiment.ts";

describe("fairnessOf empty population", () => {
  test("shares are NaN when no population was measured", () => {
    const f = fairnessOf([], new Map(), new Map());
    expect(f.population).toBe(0);
    expect(f.zeroProposalShare).toBeNaN();
    expect(f.zeroMeetingShare).toBeNaN();
    expect(f.top10Share).toBeNaN();
  });
  test("non-empty population unchanged", () => {
    const f = fairnessOf(["a", "b"], new Map([["a", 1]]), new Map([["a", 2]]));
    expect(f.zeroProposalShare).toBe(0.5);
    expect(f.zeroMeetingShare).toBe(0.5);
    expect(f.top10Share).toBe(1);
  });
});
