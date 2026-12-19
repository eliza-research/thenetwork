import { expect, test } from "vitest";
import { evaluateMissions } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const held = (participants: string[], enjoyment: Record<string, number>) =>
  ({
    source: "player",
    state: "COMPLETED",
    participants,
    status: Object.fromEntries(participants.map(id => [id, "yes"])),
    enjoyment,
  }) as unknown as ObsOpportunity;
const communities: Record<string, string> = { a: "north", b: "north", c: "south", d: "south" };
const ctx = {
  now: 0,
  start: 0,
  community: (id: string) => communities[id],
  newcomer: () => false,
  scores: [],
};
const bridgeDone = (participants: string[], enjoyment: Record<string, number>) =>
  evaluateMissions([held(participants, enjoyment)], ctx).find(m => m.id === "bridge_builder")!.done;

test("bridge builder needs every participant to have enjoyed it, not just every enjoyment entry", () => {
  // c met a and b but left no enjoyment: "they both enjoy it" is not established.
  expect(bridgeDone(["a", "b", "c"], { a: 0.9, b: 0.9 })).toBe(false);
  // A non-participant's enjoyment cannot supply the second community.
  expect(bridgeDone(["a", "b"], { a: 0.9, b: 0.9, c: 0.9 })).toBe(false);
  expect(bridgeDone(["a", "c"], { a: 0.9, c: 0.9 })).toBe(true);
  expect(bridgeDone(["a", "c", "d"], { a: 0.9, c: 0.7, d: 0.6 })).toBe(true);
});
