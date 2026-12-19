import { describe, expect, test } from "vitest";
import { growthStats, type GrowthInput } from "../src/health.ts";

const DAY = 86_400_000;
const member = (id: string, joinedAt: number) => ({ id, joined: true, declined: false, joinedAt });
const fulfilled = (memberId: string, at: number) => ({ id: `req-${memberId}`, memberId, outcome: "fulfilled", openedAt: at, fulfilledAt: at });

describe("growthStats cohort activation", () => {
  test("a first outcome before a member joined does not activate their cohort", () => {
    const input = {
      members: [member("early", 100 * DAY), member("prompt", 100 * DAY)],
      opps: [], requests: [fulfilled("early", 50 * DAY), fulfilled("prompt", 110 * DAY)],
      invitees: new Set(), invitesSent: 0, growthAsks: 0, inviters: 0,
    } as unknown as GrowthInput;
    const stats = growthStats(input);
    expect(stats.seed).toMatchObject({ joined: 2, activated: 1, rate: 0.5 });
  });
});
