import { expect, test } from "vitest";
import { evaluateMissions } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const ctx = { now: 0, start: 0, community: () => undefined, newcomer: () => false, scores: [] };
const held = (participants: string[], enjoyment: Record<string, number>) =>
  ({ source: "player", state: "COMPLETED", participants, status: {}, enjoyment }) as unknown as ObsOpportunity;
const dinnerDone = (o: ObsOpportunity) =>
  evaluateMissions([o], ctx).find(m => m.id === "dinner_party")!.done;

test("dinner party counts the people put together, not enjoyment entries", () => {
  // Three enjoyment entries (one from a non-participant) for a two-person meeting.
  expect(dinnerDone(held(["a", "b"], { a: 0.9, b: 0.9, outsider: 0.9 }))).toBe(false);
  // The same participant listed twice is still two people.
  expect(dinnerDone(held(["a", "b", "b"], { a: 0.9, b: 0.9 }))).toBe(false);
  // Three distinct participants meet even if only two left enjoyment.
  expect(dinnerDone(held(["a", "b", "c"], { a: 0.9, b: 0.8 }))).toBe(true);
});
