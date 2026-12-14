import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("timeZoneLabel separator spellings", () => {
  test("reads spaced, hyphenated and US-alias zone names like the IANA form", () => {
    expect(timeZoneLabel("America/New York")).toBe("Eastern time");
    expect(timeZoneLabel("America/New-York")).toBe("Eastern time");
    expect(timeZoneLabel("America/Los Angeles")).toBe("Pacific time");
    expect(timeZoneLabel("US/Pacific")).toBe("Pacific time");
    expect(timeZoneLabel("US/Eastern")).toBe("Eastern time");
    expect(timeZoneLabel("US/Central")).toBe("Central time");
    expect(timeZoneLabel("US/Mountain")).toBe("Mountain time");
    expect(timeZoneLabel("America/New_York")).toBe("Eastern time");
    expect(timeZoneLabel("Europe/London")).toBe("Europe/London time");
    expect(timeZoneLabel(undefined)).toBe("local time");
  });
});
