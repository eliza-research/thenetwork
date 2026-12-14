import { describe, expect, test } from "vitest";
import { reengagement, type MemberAttention } from "../src/attention.ts";

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const DAY = 86_400_000;
const member: MemberAttention = {
  memberId: "m1" as MemberAttention["memberId"], state: "normal", age: 30,
  tz: "UTC", quietHours: [22, 7], onlyWhenAsked: false,
  prefs: {
    mode: "digest", digestDays: [1, 3], digestHour: 12, digestPeriod: "week",
    categoryWeight: {}, maxItemsPerDigest: 2, romanceInDigest: false,
  },
};
const run = (over: Record<string, unknown>) => reengagement({
  member, autoPaused: true, optedOut: false,
  conversation: { outboundSinceInbound: 0 },
  joinedAt: NOW - 90 * DAY, items: [], valueHistory: [], now: NOW,
  ...over,
} as never);

describe("reengagement silence gate", () => {
  test("NaN joined/last-inbound stamps do not prove 30 days of silence", () => {
    expect(run({ joinedAt: NaN }).reason).toBe("too_soon");
    expect(run({ conversation: { outboundSinceInbound: 0, lastInboundAt: NaN } }).reason).toBe("too_soon");
  });

  test("recent inbound is still too soon; long silence reaches the item check", () => {
    expect(run({ conversation: { outboundSinceInbound: 0, lastInboundAt: NOW - DAY } }).reason).toBe("too_soon");
    expect(run({}).reason).toBe("nothing_eligible");
  });
});
