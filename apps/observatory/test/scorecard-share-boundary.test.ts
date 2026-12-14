import { describe, expect, test } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const member = (id: string) => ({
  id, name: id, city: "nyc", state: "active", joined: true, joinedAt: 0, minor: false,
  counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
}) as ScoreInput["members"][number];

const input = (over: Partial<ScoreInput>): ScoreInput => ({
  now: 1000, start: 0, members: [member("a"), member("b")], opps: [], messages: [], requests: [],
  invites: 2, accepts: 1, reviewSeconds: 0, sentProposals: 0, inviters: 1, minorContacts: 0, leaks: 0,
  ...over,
});

const valueOf = (x: ScoreInput, key: string) => scorecard(x).find(m => m.key === key)?.value;

describe("scorecard share boundary", () => {
  test("a count above its total is no share, not a share above the whole", () => {
    expect(valueOf(input({ worthwhileAnswers: { yes: 5, total: 2 } }), "worthwhile_interruption")).toBeNull();
    expect(valueOf(input({ invites: 2, accepts: 5 }), "opt_in")).toBeNull();
    expect(valueOf(input({ inviters: 5 }), "invite_rate")).toBeNull();
    expect(valueOf(input({ worthwhileAnswers: { yes: Number.NaN, total: 2 } }), "worthwhile_interruption")).toBeNull();
  });

  test("a count inside its total still reads as its share", () => {
    expect(valueOf(input({ worthwhileAnswers: { yes: 1, total: 2 } }), "worthwhile_interruption")).toBe(0.5);
    expect(valueOf(input({ invites: 2, accepts: 2 }), "opt_in")).toBe(1);
    expect(valueOf(input({ inviters: 1 }), "invite_rate")).toBe(0.5);
    expect(valueOf(input({ invites: 0, accepts: 0 }), "opt_in")).toBeNull();
  });
});
