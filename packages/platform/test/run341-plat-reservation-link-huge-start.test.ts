import { describe, expect, test } from "vitest";
import { buildVenueReservationDeepLink } from "../src/venue-provider.ts";

describe("plat-reservation-link-huge-start", () => {
  test("plat-reservation-link-huge-start", () => {
    const out = buildVenueReservationDeepLink({ provider: "resy", city: "nyc", slug: "lilia", startMs: 1e30, partySize: 2 });
    expect(out?.url).toContain("resy.com/cities/ny/lilia"); expect(out?.url).not.toContain("date=");
    const dated = buildVenueReservationDeepLink({ provider: "resy", city: "nyc", slug: "lilia", startMs: Date.UTC(2026, 0, 5, 17), partySize: 2 });
    expect(dated?.url).toContain("date=2026-01-05");
  });
});
