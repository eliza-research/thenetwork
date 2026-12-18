import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand ISO date window", () => {
  it("asks for the dates again when the ISO end is before the start", () => {
    const cmd = travelPresenceCommand("I will be in NYC from 2027-01-10 until 2027-01-05");
    expect(cmd?.city).toBe("nyc");
    expect(cmd?.dates).toBeUndefined();
  });

  it("asks for the dates again when the ISO end is the start day itself", () => {
    // The ISO end date is the first day away from the city, so an equal
    // start/end pair is an empty trip, like a reversed natural range.
    const cmd = travelPresenceCommand("I will be in NYC from 2027-01-10 until 2027-01-10");
    expect(cmd?.city).toBe("nyc");
    expect(cmd?.dates).toBeUndefined();
  });

  it("still reads a one-day ISO trip", () => {
    const cmd = travelPresenceCommand("I will be in NYC from 2027-01-10 until 2027-01-11");
    expect(cmd?.dates?.from).toBe("2027-01-10");
    expect(cmd?.dates?.to).toBe("2027-01-11");
    expect(cmd!.dates!.window.from).toBeLessThan(cmd!.dates!.window.to);
  });
});
