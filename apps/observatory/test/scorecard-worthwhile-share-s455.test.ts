import { describe, expect, it } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const input = (worthwhileAnswers: ScoreInput["worthwhileAnswers"]): ScoreInput => ({
  now: 0, start: 0, members: [], opps: [], messages: [], requests: [],
  worthwhileAnswers, invites: 0, accepts: 0, reviewSeconds: 0, sentProposals: 0,
  inviters: 0, minorContacts: null, leaks: null,
});
const worthwhile = (a: ScoreInput["worthwhileAnswers"]) =>
  scorecard(input(a)).find(m => m.key === "worthwhile_interruption");

describe("scorecard worthwhile-interruption share", () => {
  it("never reads above one or below zero", () => {
    expect(worthwhile({ yes: 15, total: 10 })?.value).toBe(1);
    expect(worthwhile({ yes: -2, total: 10 })?.value).toBe(0);
  });
  it("a malformed total has no value", () => {
    expect(worthwhile({ yes: 5, total: -10 })?.value).toBeNull();
    expect(worthwhile({ yes: 5, total: Number.NaN })?.value).toBeNull();
  });
  it("a real tally still reads as its share", () => {
    expect(worthwhile({ yes: 3, total: 4 })?.value).toBe(0.75);
  });
});
