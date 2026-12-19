import { describe, expect, test } from "vitest";
import { scorecard, type ScoreInput } from "../src/health.ts";

const DAY = 86_400_000;
const member = (id: string, joinedAt: number) => ({ id, joined: true, declined: false, joinedAt, state: "active" });
const fulfilled = (memberId: string, at: number) => ({ id: `req-${memberId}`, memberId, outcome: "fulfilled", openedAt: at, fulfilledAt: at });

describe("scorecard first outcome in 14 days", () => {
  test("a first outcome before a member joined does not count in their first 14 days", () => {
    const input = {
      now: 200 * DAY, start: 0,
      members: [member("early", 100 * DAY), member("prompt", 100 * DAY)],
      opps: [], messages: [],
      requests: [fulfilled("early", 50 * DAY), fulfilled("prompt", 110 * DAY)],
      invites: 0, accepts: 0, reviewSeconds: 0, sentProposals: 0, inviters: 0,
      minorContacts: null, leaks: null,
    } as unknown as ScoreInput;
    const metric = scorecard(input).find(m => m.key === "first_value_14d");
    expect(metric).toMatchObject({ value: 0.5, n: 2 });
  });
});
