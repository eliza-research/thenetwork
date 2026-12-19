import { expect, test } from "vitest";
import { Rng } from "@thenetwork/core";
import { assignRichness, type RichnessCandidate } from "../src/sources.ts";

const candidates = (n: number): RichnessCandidate[] =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i}`, archetype: "regular" as const, tenureDays: 30 }));

test("an all-zero richness mix falls back to the default quotas and assigns everyone", () => {
  const out = assignRichness(candidates(10), new Rng(7), {
    minimal: 0, light: 0, medium: 0, rich: 0, very_rich: 0,
  });
  expect(out.size).toBe(10);
  const counts = [...out.values()].sort();
  expect(counts.filter(t => t === "minimal")).toHaveLength(2);
  expect(counts.filter(t => t === "very_rich")).toHaveLength(1);
});

test("a NaN or negative tier weight counts as zero instead of breaking the quotas", () => {
  const nan = assignRichness(candidates(10), new Rng(7), { rich: Number.NaN });
  expect(nan.size).toBe(10);
  expect([...nan.values()]).not.toContain("rich");
  const negative = assignRichness(candidates(10), new Rng(7), { minimal: -1 });
  expect(negative.size).toBe(10);
  expect([...negative.values()]).not.toContain("minimal");
});
