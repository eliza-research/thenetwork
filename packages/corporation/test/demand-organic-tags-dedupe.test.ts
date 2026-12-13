import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import { DemandExchangeEngine } from "../src/index.ts";
describe("organic index tag deduplication", () => {
  it("duplicate and case-variant tags are stored once", () => {
    const engine = new DemandExchangeEngine({ clock: new SimClock(Date.UTC(2026, 11, 13)), rng: new Rng("dex-tags-dedupe") });
    const res = engine.indexOrganicCandidate({
      candidateId: "cand1", city: "nyc", category: "dining", name: "Bike Cafe",
      sourceKind: "public_venue", summary: "Cafe with bike parking", organicQualityScore: 88,
      tags: [" bike ", "bike", "Bike", "coffee", " coffee "],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.entry.tags).toEqual(["bike", "coffee"]);
    expect(engine.listOrganicIndex()[0]?.tags).toEqual(["bike", "coffee"]);
  });
});
