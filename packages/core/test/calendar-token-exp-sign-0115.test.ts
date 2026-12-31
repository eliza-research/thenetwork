import { describe, expect, it } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("signCalendarToken exp validation", () => {
  const base = { app: "ntwrk", oppId: "opp1", memberId: "mem1" };
  it("refuses an expiry at or before the epoch instead of signing an unverifiable token", () => {
    expect(() => signCalendarToken({ ...base, exp: 0 }, "secret")).toThrow("incomplete");
    expect(() => signCalendarToken({ ...base, exp: -1 }, "secret")).toThrow("incomplete");
  });
  it("still signs and verifies a positive expiry", () => {
    const token = signCalendarToken({ ...base, exp: 2_000_000 }, "secret");
    expect(verifyCalendarToken(token, "secret", 1_000_000)?.exp).toBe(2_000_000);
  });
});
