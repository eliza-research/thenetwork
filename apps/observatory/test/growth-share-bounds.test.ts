import { describe, expect, test } from "vitest";
import { growthStats } from "../src/health.ts";

const member = (id: string) => ({ id, joined: true, declined: false }) as never;
const input = (over: Record<string, unknown> = {}) => ({
  members: [member("a"), member("b")],
  opps: [],
  requests: [],
  invitees: new Set<string>(),
  invitesSent: 4,
  growthAsks: 2,
  inviters: 1,
  ...over,
}) as never;

describe("growthStats bounds", () => {
  test("inviters beyond the joined members cannot push the share past one", () => {
    const growth = growthStats(input({ inviters: 5, invitesSent: -3, growthAsks: Number.NaN }));
    expect(growth.inviterShare).toBe(1);
    expect(growth.invitesSent).toBe(0);
    expect(growth.growthAsks).toBe(0);
  });

  test("ordinary counts and shares are unchanged", () => {
    const growth = growthStats(input());
    expect(growth.inviterShare).toBe(0.5);
    expect(growth.invitesSent).toBe(4);
    expect(growth.growthAsks).toBe(2);
    expect(growthStats(input({ inviters: Number.POSITIVE_INFINITY })).inviterShare).toBeNull();
  });
});
