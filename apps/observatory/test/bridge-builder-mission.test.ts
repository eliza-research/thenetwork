import { expect, test } from "vitest";
import { evaluateMissions } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const held = (enjoyment: Record<string, number>) =>
  ({
    source: "player",
    state: "COMPLETED",
    participants: Object.keys(enjoyment),
    status: Object.fromEntries(Object.keys(enjoyment).map(id => [id, "yes"])),
    enjoyment,
  }) as unknown as ObsOpportunity;
const communities: Record<string, string> = { a: "north", b: "north", c: "south" };
const ctx = {
  now: 0,
  start: 0,
  community: (id: string) => communities[id],
  newcomer: () => false,
  scores: [],
};
const bridgeDone = (enjoyment: Record<string, number>) =>
  evaluateMissions([held(enjoyment)], ctx).find(m => m.id === "bridge_builder")!.done;

test("bridge builder needs two known communities, not one known plus an unknown", () => {
  expect(bridgeDone({ a: 0.9, unknown: 0.9 })).toBe(false);
  expect(bridgeDone({ a: 0.9, b: 0.9, unknown: 0.9 })).toBe(false);
  expect(bridgeDone({ a: 0.9, c: 0.9 })).toBe(true);
});
