import { describe, expect, test } from "vitest";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

describe("friends-plan whole-offer rejection naming the offered days", () => {
  const slotA = { key: "a", start: Date.UTC(2026, 9, 8, 23), end: Date.UTC(2026, 9, 9, 1), label: "Thursday 7pm" };
  const slotB = { key: "b", start: Date.UTC(2026, 9, 10, 15), end: Date.UTC(2026, 9, 10, 17), label: "Saturday 11am" };
  const slotC = { key: "c", start: Date.UTC(2026, 9, 11, 18), end: Date.UTC(2026, 9, 11, 20), label: "Sunday 2pm" };

  test("both/all of those days and those two decline the whole offer", () => {
    for (const offered of [[slotA, slotB], [slotA, slotB, slotC]]) {
      for (const reply of [
        "both of those days don't work",
        "all of those times don't work for me",
        "both of these dates don't work",
        "those two don't work",
        "these two don't work for me",
        "sorry, both of those days don't work",
        "interested but both of those days don't work",
      ]) {
        expect(parseFriendsPlanTimeReply(reply, offered), `${offered.length}:${reply}`).toEqual({ answer: "no", picks: [] });
      }
    }
  });

  test("another person's refusal and a counter stay unclear", () => {
    for (const reply of [
      "both of those days don't work for him",
      "those two don't work for him",
      "he said both of those days don't work",
      "both of those days don't work, how about Sunday?",
    ]) {
      expect(parseFriendsPlanTimeReply(reply, [slotA, slotB]), reply).toEqual({ answer: "unclear", picks: [] });
    }
  });
});
