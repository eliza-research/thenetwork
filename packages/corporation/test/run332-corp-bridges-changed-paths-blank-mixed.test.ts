import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("corp-bridges-changed-paths-blank-mixed", () => {
  test("corp-bridges-changed-paths-blank-mixed", () => {
    const seen: unknown[] = []; const corp = { sponsorship: { createCohortCard: () => ({ ok: false, code: "X", reason: "x" }) }, selfEvolution: { clusterDemand: (input: unknown) => { seen.push(input); return { ok: false, code: "X", reason: "x" }; } } }; bridgeSupplyDemandToCorporation([{ city: "nyc", unmatchedIntents: 30, belowThresholdIntents: 0, activeAdults: 100, densityTier: "dense", fillRate: 0.5 } as never], corp as never, { defaultChangedPaths: ["  ", "packages/engine/src/packs/network/vocabulary.ts", "packages/engine/src/packs/network/vocabulary.ts"] }); expect((seen[0] as { changedPaths: string[] }).changedPaths).toEqual(["packages/engine/src/packs/network/vocabulary.ts"]);
    bridgeSupplyDemandToCorporation([{ city: "nyc", unmatchedIntents: 30, belowThresholdIntents: 0, activeAdults: 100, densityTier: "dense", fillRate: 0.5 } as never], corp as never, { defaultChangedPaths: ["", " "] }); expect((seen[1] as { changedPaths: string[] }).changedPaths.length).toBe(1);
  });
});
