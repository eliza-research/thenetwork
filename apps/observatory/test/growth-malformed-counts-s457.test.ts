import { describe, expect, it } from "vitest";
import { growthStats } from "../src/health.ts";

const stats = (invitesSent: number, growthAsks: number) =>
  growthStats({ members: [], opps: [], requests: [], invitees: new Set(), invitesSent, growthAsks, inviters: 0 });

describe("growthStats with malformed tallies", () => {
  it("a negative, NaN, or infinite tally reads as zero, not as a count", () => {
    expect(stats(-3, Number.NaN)).toMatchObject({ invitesSent: 0, growthAsks: 0 });
    expect(stats(Number.POSITIVE_INFINITY, -1)).toMatchObject({ invitesSent: 0, growthAsks: 0 });
  });
  it("real tallies still read as themselves", () => {
    expect(stats(7, 2)).toMatchObject({ invitesSent: 7, growthAsks: 2 });
  });
});
