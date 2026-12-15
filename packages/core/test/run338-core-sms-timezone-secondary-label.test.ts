import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("core-sms-timezone-secondary-label", () => {
  test("core-sms-timezone-secondary-label", () => {
    expect(timeZoneLabel("America/Tijuana")).toBe("Pacific time"); expect(timeZoneLabel("America/Menominee")).toBe("Central time"); expect(timeZoneLabel("America/Shiprock")).toBe("Mountain time"); expect(timeZoneLabel("America/North_Dakota/Center")).toBe("Central time");
    expect(timeZoneLabel("America/New_York")).toBe("Eastern time"); expect(timeZoneLabel()).toBe("local time");
    expect(timeZoneLabel("America/Boise")).toBe("Mountain time"); expect(timeZoneLabel("America/Juneau")).toBe("Alaska time"); expect(timeZoneLabel("America/Indiana/Tell_City")).toBe("Central time"); expect(timeZoneLabel("America/Kentucky/Monticello")).toBe("Eastern time");
  });
});
