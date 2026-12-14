import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("corp-bridge-blank-paths", () => {
  test("corp-bridge-blank-paths", () => {
    let seen: string[] = [];
    const corp = { sponsorship: { createCohortCard: () => ({ ok: false, code: "X", reason: "x" }) }, selfEvolution: { clusterDemand: (i: never) => { seen = (i as { changedPaths: string[] }).changedPaths; return { ok: false, code: "X", reason: "x" }; } } } as never;
    bridgeSupplyDemandToCorporation([{ city: "nyc", unmatchedIntents: 30, belowThresholdIntents: 0, activeAdults: 100, densityTier: "dense", fillRate: 0.5 } as never], corp, { defaultChangedPaths: ["  "] });
    expect(seen).toEqual(["packages/engine/src/packs/network/vocabulary.ts"]);
  });
});
