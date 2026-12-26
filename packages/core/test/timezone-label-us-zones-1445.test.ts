import { describe, expect, it } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("timeZoneLabel US zone names", () => {
  it("names the US zones beyond the city defaults by their time, not their IANA path", () => {
    expect(timeZoneLabel("America/Indiana/Indianapolis")).toBe("Eastern time");
    expect(timeZoneLabel("America/Kentucky/Louisville")).toBe("Eastern time");
    expect(timeZoneLabel("America/Boise")).toBe("Mountain time");
    expect(timeZoneLabel("America/Juneau")).toBe("Alaska time");
    expect(timeZoneLabel("America/North_Dakota/Center")).toBe("Central time");
    expect(timeZoneLabel("America/Puerto_Rico")).toBe("Atlantic time");
    expect(timeZoneLabel("Etc/UTC")).toBe("UTC");
  });
  it("keeps the existing labels and the raw fallback for other zones", () => {
    expect(timeZoneLabel("America/New_York")).toBe("Eastern time");
    expect(timeZoneLabel("Europe/London")).toBe("Europe/London time");
  });
});
