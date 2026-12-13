import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand cross-year natural dates with explicit end year", () => {
  const nov2026 = Date.UTC(2026, 10, 30, 16, 0, 0);

  it("keeps until exclusive for both written months and ISO dates", () => {
    const iso = travelPresenceCommand("I'll be in NYC from 2026-12-28 until 2027-01-03", nov2026);
    const written = travelPresenceCommand("I'll be in NYC from Dec 28 until Jan 3, 2027", nov2026);
    expect(iso?.dates?.to).toBe("2027-01-03");
    expect(written?.dates).toEqual(iso?.dates);
    expect(travelPresenceCommand("I'm visiting SF May 10 until 14, 2027", nov2026)?.dates?.to).toBe("2027-05-14");
    expect(travelPresenceCommand("I'm visiting SF May 10 through 14, 2027", nov2026)?.dates?.to).toBe("2027-05-15");
  });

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

  it("asks for dates when a same-month range ends before it starts", () => {
    const apr2026 = Date.UTC(2026, 3, 1, 16, 0, 0);
    const reversed = travelPresenceCommand("I'll be in NYC June 10 to 5", apr2026);
    expect(reversed?.city).toBe("nyc");
    expect(reversed?.dates).toBeUndefined();

    const sameMonth = travelPresenceCommand("I'll be in NYC June 10 to 14", apr2026);
    expect(sameMonth?.dates?.from).toBe("2026-06-10");
    expect(sameMonth?.dates?.to).toBe("2026-06-15");
  });

  it("keeps a Dec-Jan trip that is still going on in January in the trip that started last December", () => {
    const jan2 = Date.UTC(2027, 0, 2, 17, 0, 0);
    const ongoing = travelPresenceCommand("I'm in NYC Dec 28 to Jan 3", jan2);
    expect(ongoing?.dates?.from).toBe("2026-12-28");
    expect(ongoing?.dates?.to).toBe("2027-01-04");

    const ended = travelPresenceCommand("I'll be in SF Dec 20 to Jan 1", jan2);
    expect(ended?.dates?.from).toBe("2027-12-20");
    expect(ended?.dates?.to).toBe("2028-01-02");

    const december = travelPresenceCommand("I'm in NYC Dec 28 to Jan 3", Date.UTC(2026, 11, 30, 17, 0, 0));
    expect(december?.dates?.from).toBe("2026-12-28");
    expect(december?.dates?.to).toBe("2027-01-04");

    const reversedSameMonth = travelPresenceCommand("I'll be in SF Jun 28-3", Date.UTC(2027, 4, 20, 17, 0, 0));
    expect(reversedSameMonth?.dates).toBeUndefined();

    const reversedMonths = travelPresenceCommand("I'm in NYC Aug 28 to Jul 3", Date.UTC(2027, 6, 1, 17, 0, 0));
    expect(reversedMonths?.dates?.from).toBe("2027-08-28");
  });
});

describe("travelPresenceCommand the-day end after an explicit month", () => {
  const nov2026 = Date.UTC(2026, 10, 30, 16, 0, 0);

  it("reads a the-day end day in the named month", () => {
    const cmd = travelPresenceCommand("I'll be in SF Dec 10 to the 14th", nov2026);
    expect(cmd?.city).toBe("sf");
    expect(cmd?.dates?.from).toBe("2026-12-10");
    expect(cmd?.dates?.to).toBe("2026-12-15");
    const through = travelPresenceCommand("I'm visiting SF December 10 through the 15th", nov2026);
    expect(through?.dates?.from).toBe("2026-12-10");
    expect(through?.dates?.to).toBe("2026-12-16");
    const from = travelPresenceCommand("I'll be in SF from Dec 10 until the 14th", nov2026);
    expect(from?.dates?.from).toBe("2026-12-10");
    expect(from?.dates?.to).toBe("2026-12-15");
  });

  it("still asks for dates when no month is named or the range is reversed", () => {
    const bare = travelPresenceCommand("I will be in SF the 10th to the 14th.", nov2026);
    expect(bare?.city).toBe("sf");
    expect(bare?.dates).toBeUndefined();
    const reversed = travelPresenceCommand("I'll be in SF Dec 14 to the 10th", nov2026);
    expect(reversed?.city).toBe("sf");
    expect(reversed?.dates).toBeUndefined();
  });
});
