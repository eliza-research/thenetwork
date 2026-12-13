import { expect, test } from "vitest";
import { meanEnjoyment, scoreOpportunity } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const held = (enjoyment: Record<string, number>) =>
  ({
    source: "player",
    state: "COMPLETED",
    participants: Object.keys(enjoyment),
    status: Object.fromEntries(Object.keys(enjoyment).map(id => [id, "yes"])),
    enjoyment,
  }) as unknown as ObsOpportunity;

test("meanEnjoyment ignores non-finite values instead of returning NaN/Infinity", () => {
  expect(meanEnjoyment(held({ a: 0.8, b: Number.NaN }))).toBe(0.8);
  expect(meanEnjoyment(held({ a: Number.POSITIVE_INFINITY, b: 0.5 }))).toBe(0.5);
  expect(meanEnjoyment(held({ a: Number.NaN }))).toBe(0);
});

test("meanEnjoyment clamps out-of-range fractions to 0..1", () => {
  expect(meanEnjoyment(held({ a: 1.5, b: 0.5 }))).toBe(0.75);
  expect(meanEnjoyment(held({ a: -0.5, b: 0.5 }))).toBe(0.25);
});

test("ordinary values are unchanged and meeting points stay finite", () => {
  expect(meanEnjoyment(held({ a: 0.8, b: 0.6 }))).toBeCloseTo(0.7);
  expect(meanEnjoyment(held({}))).toBe(0);
  const score = scoreOpportunity(held({ a: 0.8, b: Number.NaN }));
  expect(Number.isFinite(score.points)).toBe(true);
  expect(score.parts.some(p => p.label.includes("80% enjoyment"))).toBe(true);
});
