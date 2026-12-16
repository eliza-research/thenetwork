import { describe, expect, it } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("timezoneLabel zone names", () => {
  it("does not fall back to local time for a known IANA zone", () => {
    expect(timezoneLabel("America/Denver")).toBe("Mountain time");
    expect(timezoneLabel("America/Phoenix")).toBe("Arizona time");
    expect(timezoneLabel("America/Anchorage")).toBe("Alaska time");
    expect(timezoneLabel("Pacific/Honolulu")).toBe("Hawaii time");
    expect(timezoneLabel("America/New_York")).toBe("New York time");
    expect(timezoneLabel()).toBe("local time");
  });
});
