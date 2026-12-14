import { describe, expect, test } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("core-calendar-token-sign-field-types", () => {
  test("core-calendar-token-sign-field-types", () => {
    const exp = Date.now() + 60_000; expect(() => signCalendarToken({ app: 7, oppId: "o1", memberId: "m1", exp } as never, "secret")).toThrow(/incomplete/); expect(() => signCalendarToken({ app: "ntwrk", oppId: ["o1"], memberId: "m1", exp } as never, "secret")).toThrow(/incomplete/);
    const token = signCalendarToken({ app: "ntwrk", oppId: "o1", memberId: "m1", exp } as never, "secret"); expect(verifyCalendarToken(token, "secret", Date.now())?.oppId).toBe("o1");
  });
});
