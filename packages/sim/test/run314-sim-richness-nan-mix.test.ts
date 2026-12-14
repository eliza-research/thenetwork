import { describe, expect, test } from "vitest";
import { Rng } from "@thenetwork/core";
import { assignRichness } from "../src/sources.ts";

describe("sim-richness-nan-mix", () => {
  test("sim-richness-nan-mix", () => {
    const cands = ["a", "b", "c", "d"].map(id => ({ id, archetype: "regular" as const, tenureDays: 30 }));
    expect(assignRichness(cands, new Rng(1), { minimal: Number.NaN }).size).toBe(4);
    expect(assignRichness(cands, new Rng(1)).size).toBe(4);
  });
});
