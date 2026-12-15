import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("core-sms-timezone-aliases", () => {
  test("core-sms-timezone-aliases", () => {
    { expect(timeZoneLabel("America/Boise")).toBe("Mountain time"); expect(timeZoneLabel("America/Indiana/Indianapolis")).toBe("Eastern time"); expect(timeZoneLabel("America/North_Dakota/Center")).toBe("Central time"); }
    { expect(timeZoneLabel("America/Denver")).toBe("Mountain time"); expect(timeZoneLabel("Europe/London")).toBe("Europe/London time"); }
  });
});
