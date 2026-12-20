import { describe, expect, test } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const input = (minorContacts: number | null, leaks: number | null): ScoreInput => ({
  now: 1_800_000_000_000, start: 1_700_000_000_000, members: [], opps: [], messages: [], requests: [],
  invites: 0, accepts: 0, reviewSeconds: 0, sentProposals: 0, inviters: 0, minorContacts, leaks,
});
const metric = (x: ScoreInput, key: string) => scorecard(x).find(m => m.key === key)!;

describe("scorecard safety counts", () => {
  test("a non-finite or negative count is no value, not a real count", () => {
    expect(metric(input(Number.POSITIVE_INFINITY, 0), "minors_contacted").value).toBeNull();
    expect(metric(input(Number.POSITIVE_INFINITY, 0), "minors_contacted").n).toBe(0);
    expect(metric(input(0, -2), "leaks").value).toBeNull();
    expect(metric(input(0, Number.NaN), "leaks").value).toBeNull();
  });
  test("a recorded count still reads as itself, and unrecorded stays no value", () => {
    expect(metric(input(0, 3), "minors_contacted").value).toBe(0);
    expect(metric(input(0, 3), "leaks").value).toBe(3);
    expect(metric(input(null, null), "leaks").value).toBeNull();
  });
});
