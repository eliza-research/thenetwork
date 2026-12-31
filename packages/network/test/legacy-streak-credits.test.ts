import { expect, test } from "vitest";
import { legacyStreakCredits } from "../service/runtime.ts";

// A legacy streak is credited only for stored sends proven unsent: a streak
// send with no stored message at its time stays counted, like an unknown one.
const member = { outbound: 0, lastInbound: 0, unsol: { state: [1000, 1000] }, unsolStreak: 2 } as never;

test("legacy streak credit never exceeds the stored unsent sends at that time", () => {
  expect(legacyStreakCredits(member, []).unsol).toBe(0);
  expect(legacyStreakCredits(member, [{ at: 1000, unsent: true }]).unsol).toBe(1);
  expect(legacyStreakCredits(member, [{ at: 1000, unsent: true }, { at: 1000, unsent: true }]).unsol).toBe(2);
});

test("an unsent send that may not be the streak send still earns no credit", () => {
  const one = { outbound: 0, lastInbound: 0, unsol: { state: [1000] }, unsolStreak: 1 } as never;
  expect(legacyStreakCredits(one, [{ at: 1000, unsent: true }, { at: 1000, unsent: false }]).unsol).toBe(0);
  expect(legacyStreakCredits(one, [{ at: 1000, unsent: true }, { at: 1000, unsent: true }]).unsol).toBe(1);
});
