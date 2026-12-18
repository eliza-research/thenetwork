import { describe, expect, it } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const input = (yes: number, total: number): ScoreInput => ({
  now: 0, start: 0, members: [], opps: [], messages: [], requests: [],
  worthwhileAnswers: { yes, total },
  invites: 0, accepts: 0, reviewSeconds: 0, sentProposals: 0, inviters: 0,
  minorContacts: null, leaks: null,
});

describe("scorecard metric target flag", () => {
  it("met agrees with the rounded value the metric reports", () => {
    const metric = scorecard(input(6996, 10000)).find(m => m.key === "worthwhile_interruption");
    expect(metric?.value).toBe(0.7);
    expect(metric?.met).toBe(true);
  });
});
