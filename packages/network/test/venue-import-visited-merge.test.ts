import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";
describe("VenueManager importState visited/rejected", () => {
  test("duplicate member entries merge and blank/padded ids clean", () => {
    const vm = new VenueManager({ seedVenues: [] });
    vm.importState({ venues: [], visited: [["m1" as never, ["v1"]], ["m1" as never, [" v2 ", "", "v1"]]], rejected: [["m1" as never, ["v3"]], ["m1" as never, ["v4"]]], externalFetchCount: 0, openCheckCount: 0, customCatalog: true });
    expect(vm.visitedBy("m1" as never).sort()).toEqual(["v1", "v2"]);
    expect(vm.rejectedBy("m1" as never).sort()).toEqual(["v3", "v4"]);
  });
});
