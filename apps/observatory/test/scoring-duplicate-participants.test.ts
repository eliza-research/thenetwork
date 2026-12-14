import { describe, expect, it } from "vitest";
import { meanEnjoyment, scoreOpportunity } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (participants: string[], enjoyment: Record<string, number>) => ({
  participants, enjoyment, state: "COMPLETED",
  status: Object.fromEntries(participants.map(id => [id, "attended"])),
}) as unknown as ObsOpportunity;

describe("scoring duplicate participants and non-finite enjoyment", () => {
  it("the same participant twice scores once", () => {
    expect(scoreOpportunity(opp(["a", "a", "b"], { a: 1, b: 1 })).points)
      .toBe(scoreOpportunity(opp(["a", "b"], { a: 1, b: 1 })).points);
  });
  it("a NaN enjoyment does not poison the mean", () => {
    expect(meanEnjoyment(opp(["a", "b"], { a: Number.NaN, b: 0.5 }))).toBe(0.5);
  });
});
