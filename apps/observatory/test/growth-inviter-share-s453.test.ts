import { describe, expect, test } from "vitest";
import { growthStats } from "../src/health.ts";

const stats = (inviters: number) => growthStats({
  members: [
    { id: "a", joined: true, declined: false },
    { id: "b", joined: true, declined: false },
  ],
  opps: [], requests: [], invitees: new Set(),
  invitesSent: 0, growthAsks: 0, inviters,
} as never);

describe("growthStats inviterShare", () => {
  test("more inviters than joined members never reads above one", () => {
    expect(stats(3).inviterShare).toBe(1);
  });

  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("a malformed inviter count %j has no share", (n) => {
    expect(stats(n).inviterShare).toBeNull();
  });

  test("a real share is unchanged", () => {
    expect(stats(1).inviterShare).toBe(0.5);
  });
});
