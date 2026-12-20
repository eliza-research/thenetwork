import { describe, expect, test } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const input = (reviewSeconds: number, sentProposals: number): ScoreInput => ({
  now: 1_800_000_000_000, start: 1_700_000_000_000, members: [], opps: [], messages: [], requests: [],
  invites: 0, accepts: 0, reviewSeconds, sentProposals, inviters: 0, minorContacts: null, leaks: null,
});
const minutes = (x: ScoreInput) => scorecard(x).find(m => m.key === "reviewer_minutes")!;

describe("reviewer minutes", () => {
  test("non-finite review time is no value, not infinite minutes", () => {
    expect(minutes(input(Number.POSITIVE_INFINITY, 2)).value).toBeNull();
    expect(minutes(input(120, Number.POSITIVE_INFINITY)).value).toBeNull();
    expect(minutes(input(120, Number.POSITIVE_INFINITY)).n).toBe(0);
  });
  test("recorded review time still averages per sent proposal", () => {
    expect(minutes(input(120, 2)).value).toBe(1);
    expect(minutes(input(0, 2)).value).toBeNull();
  });
});
