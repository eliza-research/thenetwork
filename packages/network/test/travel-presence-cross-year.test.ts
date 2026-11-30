import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand cross-year natural dates with explicit end year", () => {
  const nov2026 = Date.UTC(2026, 10, 30, 16, 0, 0);

  it("infers the previous year for the start date when only the end year is written across Dec-Jan", () => {
    const cmd = travelPresenceCommand("I'll be in NYC Dec 28 to Jan 3, 2027", nov2026);
    expect(cmd?.city).toBe("nyc");
    expect(cmd?.dates?.from).toBe("2026-12-28");
    expect(cmd?.dates?.to).toBe("2027-01-04");
  });

  it("handles hyphenated cross-year ranges with an explicit end year even without a reference clock", () => {
    const cmd = travelPresenceCommand("I'm visiting SF December 29 - January 4, 2027");
    expect(cmd?.city).toBe("sf");
    expect(cmd?.dates?.from).toBe("2026-12-29");
    expect(cmd?.dates?.to).toBe("2027-01-05");
  });

  it("keeps same-year explicit-end-year ranges in the same year and still rejects inverted explicit years", () => {
    const sameYear = travelPresenceCommand("I'll be in NYC Jan 5 to Feb 10, 2027", nov2026);
    expect(sameYear?.dates?.from).toBe("2027-01-05");
    expect(sameYear?.dates?.to).toBe("2027-02-11");

    const inverted = travelPresenceCommand("I'll be in NYC Dec 28, 2027 to Jan 3, 2027", nov2026);
    expect(inverted?.city).toBe("nyc");
    expect(inverted?.dates).toBeUndefined();
  });
});
