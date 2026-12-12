import { describe, expect, test } from "vitest";
import type { TimeOption } from "@thenetwork/core";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

const slotA: TimeOption = { key: "a", start: Date.UTC(2026, 9, 8, 23), end: Date.UTC(2026, 9, 9, 1), label: "Thursday 7pm" };
const slotB: TimeOption = { key: "b", start: Date.UTC(2026, 9, 10, 15), end: Date.UTC(2026, 9, 10, 17), label: "Saturday 11am" };

describe("parseFriendsPlanTimeReply whole-offer rejection tails", () => {
  test("none-of-those and can't-do-either forms decline the whole offer", () => {
    for (const reply of ["none of those work", "none of them work for me", "thanks, but none of those work",
      "can't do either", "I can't do either of those", "sorry, can't do either"]) {
      expect(parseFriendsPlanTimeReply(reply, [slotA, slotB]), reply).toEqual({ answer: "no", picks: [] });
    }
  });

  test("counter-offers and reported speech stay unclear", () => {
    for (const reply of ["neither, how about Sunday?", "he said neither works"]) {
      expect(parseFriendsPlanTimeReply(reply, [slotA, slotB]), reply).toEqual({ answer: "unclear", picks: [] });
    }
  });
});
