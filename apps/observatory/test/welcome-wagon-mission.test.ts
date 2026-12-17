import { expect, test } from "vitest";
import { evaluateMissions } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const held = (participants: string[], status: Record<string, string>, enjoyment: Record<string, number>) =>
  ({
    source: "player",
    state: "COMPLETED",
    participants,
    status,
    enjoyment,
    meetingAt: 1_000,
  }) as unknown as ObsOpportunity;
const ctx = {
  now: 2_000,
  start: 0,
  community: () => undefined,
  newcomer: (id: string) => id === "new",
  scores: [],
};
const welcomeDone = (o: ObsOpportunity) =>
  evaluateMissions([o], ctx).find(m => m.id === "welcome_wagon")!.done;

test("welcome wagon counts an attended newcomer who left no enjoyment", () => {
  expect(welcomeDone(held(["new", "a"], { new: "attended", a: "attended" }, { a: 0.9 }))).toBe(true);
});

test("welcome wagon ignores enjoyment from someone who did not attend", () => {
  expect(welcomeDone(held(["a", "b"], { a: "attended", b: "attended" }, { new: 0.9, a: 0.9 }))).toBe(false);
  expect(welcomeDone(held(["new", "a"], { new: "no_show", a: "attended" }, { new: 0.9, a: 0.9 }))).toBe(false);
});
