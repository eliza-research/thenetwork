import { describe, expect, test } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("core-calendar-token-ics-uppercase", () => {
  test("core-calendar-token-ics-uppercase", () => {
    { const payload = { app: "ntwrk", oppId: "o1", memberId: "m1", exp: 2000000000 }; const token = signCalendarToken(payload, "secret"); expect(verifyCalendarToken(`${token}.ICS`, "secret", 1000)).toEqual(payload); }
    { const payload = { app: "ntwrk", oppId: "o1", memberId: "m1", exp: 2000000000 }; const token = signCalendarToken(payload, "secret"); expect(verifyCalendarToken(`${token}.ics`, "secret", 1000)).toEqual(payload); expect(verifyCalendarToken(`${token}.ICS`, "wrong", 1000)).toBeUndefined(); }
  });
});
