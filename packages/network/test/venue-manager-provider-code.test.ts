import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";
describe("VenueManager provider closure codes", () => {
  test("CLOSED_PERMANENTLY quarantines as permanently closed", () => {
    const vm = new VenueManager({ seedVenues: [] });
    const venue = vm.recordOrganicMention("nyc", "Blue Bottle Coffee", "Williamsburg");
    const out = vm.quarantineVenue(venue.id, "member-1" as never, 1_760_000_000_000, "CLOSED_PERMANENTLY" as never);
    expect(out?.status).toBe("closed_permanent");
    expect(out?.lastVerifiedAt).toBe(1_760_000_000_000);
  });
});
