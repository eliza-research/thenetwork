import { describe, expect, test } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("core-calendar-token-blank-fields", () => {
  test("core-calendar-token-blank-fields", () => {
    expect(() => signCalendarToken({ app: " ", oppId: "opp1", memberId: "mem1", exp: 2_000_000 }, "secret")).toThrow("incomplete"); expect(() => signCalendarToken({ app: "ntwrk", oppId: "opp1", memberId: "mem1", exp: 0 }, "secret")).toThrow("incomplete");
    const token = signCalendarToken({ app: "ntwrk", oppId: "opp1", memberId: "mem1", exp: 2_000_000 }, "secret"); expect(verifyCalendarToken(token, "secret", 1_000_000)?.oppId).toBe("opp1");
  });
});
