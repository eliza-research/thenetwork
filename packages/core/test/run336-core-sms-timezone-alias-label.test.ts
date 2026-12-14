import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("core-sms-timezone-alias-label", () => {
  test("core-sms-timezone-alias-label", () => {
    expect(timeZoneLabel("US/Pacific")).toBe("Pacific time"); expect(timeZoneLabel("America/Boise")).toBe("Mountain time"); expect(timeZoneLabel("America/Indiana/Indianapolis")).toBe("Eastern time"); expect(timeZoneLabel("Etc/GMT")).toBe("UTC");
    expect(timeZoneLabel("America/New_York")).toBe("Eastern time"); expect(timeZoneLabel()).toBe("local time");
  });
});
