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

  test("corrupt imported budget is clamped fail-closed", async () => {
    let searches = 0;
    const provider: ExternalVenueProvider = {
      async search() {
        searches++;
        return [];
      },
    };
    const cases: Array<[number, number]> = [
      [1e9, 2],
      [Number.POSITIVE_INFINITY, 2],
      [1.9, 1],
      [-5, 0],
      [Number.NaN, 0],
    ];
    for (const [imported, expected] of cases) {
      const vm = new VenueManager({ seedVenues: [], provider, apiBudgetRemaining: 2 });
      vm.importState({
        venues: [],
        visited: [],
        rejected: [],
        externalFetchCount: 0,
        openCheckCount: 0,
        apiBudgetRemaining: imported,
        customCatalog: true,
      });
      expect(vm.exportState().apiBudgetRemaining).toBe(expected);
    }
    const exhausted = new VenueManager({ seedVenues: [], provider, apiBudgetRemaining: 2 });
    exhausted.importState({
      venues: [],
      visited: [],
      rejected: [],
      externalFetchCount: 0,
      openCheckCount: 0,
      apiBudgetRemaining: Number.NaN,
      customCatalog: true,
    });
    await exhausted.pickForMatchAsync(request, request.startMs);
    expect(searches).toBe(0);
  });

  test("legacy derivation uses persisted initial budget over constructor budget", async () => {
    let searches = 0;
    const provider: ExternalVenueProvider = {
      async search() {
        searches++;
        return [];
      },
    };
    const vm = new VenueManager({ seedVenues: [], provider, apiBudgetRemaining: 100 });
    vm.importState({
      venues: [],
      visited: [],
      rejected: [],
      externalFetchCount: 1,
      openCheckCount: 0,
      initialApiBudget: 1,
      customCatalog: true,
    });
    await vm.pickForMatchAsync(request, request.startMs);
    expect(searches).toBe(0);
    expect(vm.exportState().apiBudgetRemaining).toBe(0);
  });
});
