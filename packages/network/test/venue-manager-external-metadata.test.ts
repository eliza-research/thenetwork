import { describe, expect, test } from "vitest";
import {
  ALL_SEED_VENUES,
  attachVenueExternalMetadata,
  readVenueExternalMetadata,
} from "@thenetwork/core";
import { VenueManager } from "../src/venue-manager.ts";

describe("VenueManager seed mutation tracking", () => {
  test("seed venue external-metadata-only change survives export/import", () => {
    const seed = ALL_SEED_VENUES.find(v => v.public === true)!;
    const vm = new VenueManager();
    vm.upsertVenue({
      ...seed,
      fsqPlaceId: "fsq-corrected-id",
      resySlug: "ny/corrected-resy",
      openTableSlug: "corrected-opentable",
    });
    const exported = vm.exportState().venues.find(v => v.id === seed.id);
    expect(exported?.fsqPlaceId).toBe("fsq-corrected-id");
    expect(exported?.resySlug).toBe("ny/corrected-resy");
    expect(exported?.openTableSlug).toBe("corrected-opentable");
    const restored = new VenueManager();
    restored.importState(vm.exportState());
    expect(restored.getVenue(seed.id)?.fsqPlaceId).toBe("fsq-corrected-id");
    expect(restored.getVenue(seed.id)?.resySlug).toBe("ny/corrected-resy");
    expect(restored.getVenue(seed.id)?.openTableSlug).toBe("corrected-opentable");
  });

  test("enrichment via attachVenueExternalMetadata persists through export/import", () => {
    const seed = ALL_SEED_VENUES.find(v => v.public === true)!;
    const enriched = attachVenueExternalMetadata(seed, {
      fsqPlaceId: "fsq-enriched-id",
      resySlug: "ny/enriched-resy",
      openTableSlug: "enriched-opentable",
    });
    const vm = new VenueManager();
    vm.upsertVenue(enriched);
    const restored = new VenueManager();
    restored.importState(vm.exportState());
    expect(readVenueExternalMetadata(restored.getVenue(seed.id)!)).toEqual({
      fsqPlaceId: "fsq-enriched-id",
      resySlug: "ny/enriched-resy",
      openTableSlug: "enriched-opentable",
    });
  });
});
