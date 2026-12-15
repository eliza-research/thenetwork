import { describe, expect, test } from "vitest";
import { buildVenueReservationDeepLink } from "../src/venue-provider.ts";

describe("plat-reservation-provider-unknown", () => {
  test("plat-reservation-provider-unknown", () => {
    expect(buildVenueReservationDeepLink({ provider: "bogus" as never, slug: "cafe" })).toBeUndefined();
    expect(buildVenueReservationDeepLink({ provider: "opentable", slug: "cafe" })?.provider).toBe("opentable");
  });
});
