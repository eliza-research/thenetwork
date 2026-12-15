import { describe, expect, test } from "vitest";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

describe("friends-plan whole-offer rejection naming both dates", () => {
  const slotA = { key: "a", start: Date.UTC(2026, 9, 8, 23), end: Date.UTC(2026, 9, 9, 1), label: "Thursday 7pm" };
  const slotB = { key: "b", start: Date.UTC(2026, 9, 10, 15), end: Date.UTC(2026, 9, 10, 17), label: "Saturday 11am" };
  const slotC = { key: "c", start: Date.UTC(2026, 9, 11, 18), end: Date.UTC(2026, 9, 11, 20), label: "Sunday 2pm" };

  test("both/all dates decline the whole offer like both/all days", () => {
    for (const offered of [[slotA, slotB], [slotA, slotB, slotC]]) {
      for (const reply of [
        "both dates don't work",
        "all dates don't work for me",
        "both dates won't work",
        "both dates are out",
        "all dates are unavailable",
        "sorry, both dates don't work",
      ]) {
        expect(parseFriendsPlanTimeReply(reply, offered), `${offered.length}:${reply}`).toEqual({ answer: "no", picks: [] });
      }
    }
  });

  test("another person's refusal and a counter stay unclear", () => {
    for (const reply of [
      "both dates don't work for him",
      "he said both dates don't work",
      "both dates don't work, how about Sunday?",
    ]) {
      expect(parseFriendsPlanTimeReply(reply, [slotA, slotB]), reply).toEqual({ answer: "unclear", picks: [] });
    }
  });
});
