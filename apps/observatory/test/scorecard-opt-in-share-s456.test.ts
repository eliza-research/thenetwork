import { describe, expect, it } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const input = (invites: number, accepts: number): ScoreInput => ({
  now: 0, start: 0, members: [], opps: [], messages: [], requests: [],
  invites, accepts, reviewSeconds: 0, sentProposals: 0,
  inviters: 0, minorContacts: null, leaks: null,
});
const optIn = (invites: number, accepts: number) =>
  scorecard(input(invites, accepts)).find(m => m.key === "opt_in");

describe("scorecard opt-in share", () => {
  it("never reads above one or below zero", () => {
    expect(optIn(10, 15)?.value).toBe(1);
    expect(optIn(10, -2)?.value).toBe(0);
    expect(optIn(10, Number.NaN)?.value).toBe(0);
  });
  it("a malformed invite count has no value", () => {
    expect(optIn(-10, 5)?.value).toBeNull();
    expect(optIn(Number.NaN, 5)?.value).toBeNull();
  });
  it("a real tally still reads as its share", () => {
    expect(optIn(4, 3)?.value).toBe(0.75);
  });
});
