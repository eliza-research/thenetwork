import { describe, expect, test } from "vitest";
import { breakInLimit, capFor, type MemberAttention } from "../src/attention.ts";

const member = (state: string, age = 30): MemberAttention => ({
  memberId: "m1", state, age, tz: "America/New_York", quietHours: [22, 8], onlyWhenAsked: false,
  prefs: { mode: "digest", digestDays: [1], digestHour: 12, digestPeriod: "week", categoryWeight: {}, maxItemsPerDigest: 1, romanceInDigest: false },
} as MemberAttention);

describe("interruption caps for a state the config does not name", () => {
  test("an unrecognised state is capped at zero instead of throwing", () => {
    expect(capFor(member("retired"))).toEqual({ limit: 0, periodDays: 7 });
    expect(capFor(member("retired", 15))).toEqual({ limit: 0, periodDays: 7 });
    expect(breakInLimit(member("retired"))).toEqual({ limit: 0, periodDays: 7 });
  });

  test("named states keep their caps", () => {
    expect(capFor(member("normal")).limit).toBeGreaterThan(0);
    expect(capFor(member("paused")).limit).toBe(0);
    expect(breakInLimit(member("normal")).limit).toBeGreaterThanOrEqual(0);
  });
});
