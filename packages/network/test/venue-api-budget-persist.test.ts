import { describe, expect, test } from "vitest";
import { VenueManager, type ExternalVenueProvider } from "../src/venue-manager.ts";

const member = (memberId: string) => ({
  memberId,
  age: 29,
  drinksAlcohol: true,
  vegetarian: false,
  vegan: false,
  wheelchairNeeded: false,
  maxBudgetTier: 4 as const,
  visitedVenueIds: [],
  rejectedVenueIds: [],
});

const request = {
  city: "nyc" as const,
  mode: "love" as const,
  startMs: Date.UTC(2026, 9, 8, 19, 0),
  memberAreas: ["East Village", "SoHo"],
  members: [member("u1"), member("u2")],
};

describe("VenueManager external API budget persistence", () => {
  test("exhausted budget stays exhausted across export/import restart", async () => {
    let searches = 0;
    const provider: ExternalVenueProvider = {
      async search() {
        searches++;
        return [];
      },
    };
    const vm = new VenueManager({ seedVenues: [], provider, apiBudgetRemaining: 1 });
    await vm.pickForMatchAsync(request, request.startMs);
    await vm.pickForMatchAsync(request, request.startMs);
    expect(searches).toBe(1);

    const restored = new VenueManager({ seedVenues: [], provider, apiBudgetRemaining: 1 });
    restored.importState(JSON.parse(JSON.stringify(vm.exportState())));
    await restored.pickForMatchAsync(request, request.startMs);
    expect(searches).toBe(1);
    expect(restored.exportState().externalFetchCount).toBe(1);
  });

  test("legacy state without budget field derives remaining from fetch count", async () => {
    let searches = 0;
    const provider: ExternalVenueProvider = {
      async search() {
        searches++;
        return [];
      },
    };
    const vm = new VenueManager({ seedVenues: [], provider, apiBudgetRemaining: 1 });
    vm.importState({
      venues: [],
      visited: [],
      rejected: [],
      externalFetchCount: 1,
      openCheckCount: 0,
      customCatalog: true,
    });
    await vm.pickForMatchAsync(request, request.startMs);
    expect(searches).toBe(0);
  });
});
