import { describe, expect, it } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("timeZoneLabel zone names", () => {
  it("names the US/Canada zones beyond the four continental defaults", () => {
    expect(timeZoneLabel("America/Phoenix")).toBe("Arizona time");
    expect(timeZoneLabel("America/Anchorage")).toBe("Alaska time");
    expect(timeZoneLabel("Pacific/Honolulu")).toBe("Hawaii time");
    expect(timeZoneLabel("America/Detroit")).toBe("Eastern time");
    expect(timeZoneLabel("America/Denver")).toBe("Mountain time");
    expect(timeZoneLabel("Europe/London")).toBe("Europe/London time");
  });
});
