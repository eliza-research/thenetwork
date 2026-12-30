import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES } from "@thenetwork/core";
import { VenueManager } from "../src/venue-manager.ts";
import { START } from "./mini.ts";

const venueId = ALL_SEED_VENUES.find(v => v.status === "active")!.id;

describe("venue closure reports need two independent reporters", () => {
  test("one member reporting twice stays suspect, a second member confirms permanent closure", () => {
    const vm = new VenueManager();
    expect(vm.quarantineVenue(venueId, "ana", START)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(vm.quarantineVenue(venueId, "ana", START + 60_000)).toMatchObject({ status: "suspect_closed", closureReports: 1 });

    const restored = new VenueManager();
    restored.importState(vm.exportState());
    expect(restored.quarantineVenue(venueId, "ana", START + 120_000)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(restored.quarantineVenue(venueId, "ben", START + 180_000)).toMatchObject({ status: "closed_permanent", closureReports: 2 });
  });

  test("repeated closed feedback from one member counts once", () => {
    const vm = new VenueManager();
    const closed = { venueClosed: true, venueIssues: [], notInterested: false };
    expect(vm.recordFeedback(venueId, "ana", [], closed, START)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(vm.recordFeedback(venueId, "ana", [], closed, START + 60_000)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(vm.recordFeedback(venueId, "ben", [], closed, START + 120_000)).toMatchObject({ status: "closed_permanent", closureReports: 2 });
  });

  test("legacy closure count without known reporters cannot confirm permanent closure", () => {
    const seed = ALL_SEED_VENUES.find(v => v.id === venueId)!;
    const vm = new VenueManager();
    vm.importState({
      venues: [{ ...seed, status: "suspect_closed", closureReports: 1, closureReporters: [] }],
      visited: [],
      rejected: [],
      externalFetchCount: 0,
      openCheckCount: 0,
    });
    expect(vm.quarantineVenue(venueId, "ana", START)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(vm.quarantineVenue(venueId, "ana", START + 60_000)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(vm.quarantineVenue(venueId, "ben", START + 120_000)).toMatchObject({ status: "closed_permanent", closureReports: 2 });
  });

  test("closure count above the known reporters resyncs instead of confirming closure", () => {
    const seed = ALL_SEED_VENUES.find(v => v.id === venueId)!;
    const vm = new VenueManager();
    vm.importState({
      venues: [{ ...seed, status: "suspect_closed", closureReports: 3, closureReporters: ["ana"] }],
      visited: [],
      rejected: [],
      externalFetchCount: 0,
      openCheckCount: 0,
    });
    expect(vm.quarantineVenue(venueId, "ana", START)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(vm.quarantineVenue(venueId, "ben", START + 60_000)).toMatchObject({ status: "closed_permanent", closureReports: 2 });
  });

  test("provider permanent confirmation still closes the venue after one user report", () => {
    const vm = new VenueManager();
    expect(vm.quarantineVenue(venueId, "ana", START)).toMatchObject({ status: "suspect_closed", closureReports: 1 });
    expect(vm.quarantineVenue(venueId, "ana", START + 60_000, "closed_permanent")?.status).toBe("closed_permanent");
  });
});
