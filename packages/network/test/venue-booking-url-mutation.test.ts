import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES } from "@thenetwork/core";
import { VenueManager } from "../src/venue-manager.ts";

describe("VenueManager bookingUrl mutation tracking", () => {
  test("a seed venue booking-link-only change survives export/import", () => {
    const seed = ALL_SEED_VENUES.find(v => v.public === true)!;
    const vm = new VenueManager();
    vm.upsertVenue({ ...seed, bookingUrl: "https://example.com/book" });
    expect(vm.exportState().venues.find(v => v.id === seed.id)?.bookingUrl).toBe("https://example.com/book");
    const restored = new VenueManager();
    restored.importState(vm.exportState());
    expect(restored.getVenue(seed.id)?.bookingUrl).toBe("https://example.com/book");
  });

});
