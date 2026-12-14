import { describe, expect, test } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("core-calendar-token-overlong-sign", () => {
  test("core-calendar-token-overlong-sign", () => {
    expect(() => signCalendarToken({ app: "ntwrk", oppId: "o".repeat(400), memberId: "m1", exp: Date.now() + 60000 }, "s")).toThrow(/too long/);
    const t = signCalendarToken({ app: "ntwrk", oppId: "o1", memberId: "m1", exp: Date.now() + 60000 }, "s");
    expect(verifyCalendarToken(t, "s", Date.now())?.oppId).toBe("o1");
  });
});
