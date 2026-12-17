import { describe, expect, it } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("timeZoneLabel trim/case", () => {
  it("reads padded and lower-case zones like the canonical zone", () => {
    expect(timeZoneLabel("America/New_York")).toBe("Eastern time");
    expect(timeZoneLabel(" utc")).toBe("UTC");
    expect(timeZoneLabel("america/los_angeles")).toBe("Pacific time");
    expect(timeZoneLabel(" America/Chicago ")).toBe("Central time");
  });
  it("whitespace-only is local time and unknown zones keep their trimmed name", () => {
    expect(timeZoneLabel("  ")).toBe("local time");
    expect(timeZoneLabel(undefined)).toBe("local time");
    expect(timeZoneLabel(" Europe/London ")).toBe("Europe/London time");
  });
});
