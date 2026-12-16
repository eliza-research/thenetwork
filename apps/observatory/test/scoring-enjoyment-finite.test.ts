import { expect, test } from "vitest";
import { meanEnjoyment, scoreOpportunity } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const held = (enjoyment: Record<string, number>) =>
  ({
    source: "player",
    state: "COMPLETED",
    participants: Object.keys(enjoyment),
    status: Object.fromEntries(Object.keys(enjoyment).map(id => [id, "attended"])),
    enjoyment,
  }) as unknown as ObsOpportunity;

test("corrupt enjoyment samples cannot poison the score", () => {
  expect(meanEnjoyment(held({ a: 0.8, b: Number.POSITIVE_INFINITY }))).toBe(0.8);
  expect(meanEnjoyment(held({ a: Number.NaN, b: 0.6 }))).toBe(0.6);
  expect(meanEnjoyment(held({ a: 2, b: -1 }))).toBe(0.5);
  expect(Number.isFinite(scoreOpportunity(held({ a: Number.POSITIVE_INFINITY })).points)).toBe(true);
});
