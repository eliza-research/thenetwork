import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("core-sms-timezone-secondary-label", () => {
  test("core-sms-timezone-secondary-label", () => {
    expect(timeZoneLabel("America/Tijuana")).toBe("Pacific time"); expect(timeZoneLabel("America/Menominee")).toBe("Central time"); expect(timeZoneLabel("America/Shiprock")).toBe("Mountain time"); expect(timeZoneLabel("America/North_Dakota/Center")).toBe("Central time");
    expect(timeZoneLabel("America/New_York")).toBe("Eastern time"); expect(timeZoneLabel()).toBe("local time");
  });
});
