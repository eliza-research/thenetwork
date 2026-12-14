import { describe, expect, it } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("signCalendarToken rev validation", () => {
  const base = { app: "ntwrk", oppId: "opp1", memberId: "mem1", exp: 2_000_000 };
  it("refuses a negative or fractional rev instead of signing an unverifiable token", () => {
    expect(() => signCalendarToken({ ...base, rev: -1 }, "secret")).toThrow("incomplete");
    expect(() => signCalendarToken({ ...base, rev: 1.5 }, "secret")).toThrow("incomplete");
  });
  it("still signs and verifies a whole non-negative rev", () => {
    const token = signCalendarToken({ ...base, rev: 2 }, "secret");
    expect(verifyCalendarToken(token, "secret", 1_000_000)?.rev).toBe(2);
  });
});
