import { describe, expect, test } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";
describe("calendar token blank ids and expiry", () => {
  test("blank ids and non-positive expiry refuse to sign; padded .ICS verifies", () => {
    const base = { app: "ntwrk", oppId: "opp1", memberId: "mem1", exp: 2_000_000 };
    expect(() => signCalendarToken({ ...base, app: "  " }, "secret")).toThrow("incomplete");
    expect(() => signCalendarToken({ ...base, exp: -5 }, "secret")).toThrow("incomplete");
    const token = signCalendarToken({ ...base, oppId: " opp1 " }, "secret");
    expect(verifyCalendarToken(`  ${token}.ICS  `, "secret", 1_000_000)?.oppId).toBe("opp1");
  });
});
