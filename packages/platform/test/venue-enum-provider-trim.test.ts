import { describe, expect, test } from "vitest";
import { noiseLevelFromDb, venueProviderIds, venueStatusFromDb, venueStatusToDb, workIntroChannelToDb } from "../src/venue-store.ts";
describe("venue enum and provider id normalisation", () => {
  test("padded and upper-case spellings read canonically", () => {
    expect(venueStatusFromDb(" closed_permanent ")).toBe("closed_permanent");
    expect(venueStatusFromDb("CLOSED_TEMPORARY")).toBe("closed_temporary");
    expect(venueStatusToDb(" Active " as never)).toBe("active");
    expect(noiseLevelFromDb(" Loud ")).toBe("loud");
    expect(workIntroChannelToDb(" WarmEmail " as never)).toBe("warm_email");
    expect(venueProviderIds({ googlePlaceId: " gp1 ", yelpId: "  ", source: "listing", externalPlaceId: " y1 " } as never)).toEqual({ googlePlaceId: "gp1", yelpId: "y1" });
  });
});
