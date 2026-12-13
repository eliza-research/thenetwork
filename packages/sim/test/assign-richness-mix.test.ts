import { describe, expect, it } from "vitest";
import { Rng } from "@thenetwork/core";
import { assignRichness } from "../src/sources.ts";
const cands = Array.from({ length: 20 }, (_, i) => ({
  id: `c${i}`, archetype: "regular", tenureDays: 90,
})) as never;
describe("assignRichness mix", () => {
  it("covers every candidate on a bad mix", () => {
    expect(assignRichness(cands, new Rng(1), { minimal: -1, light: Number.NaN }).size).toBe(20);
    expect(assignRichness(cands, new Rng(1), {
      minimal: 0, light: 0, medium: 0, rich: 0, very_rich: 0,
    }).size).toBe(20);
  });
});
