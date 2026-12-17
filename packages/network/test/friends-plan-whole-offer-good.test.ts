import { describe, expect, test } from "vitest";
import type { TimeOption } from "@thenetwork/core";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

const slotA: TimeOption = { key: "a", start: Date.UTC(2026, 9, 8, 23), end: Date.UTC(2026, 9, 9, 1), label: "Thursday 7pm" };
const slotB: TimeOption = { key: "b", start: Date.UTC(2026, 9, 10, 15), end: Date.UTC(2026, 9, 10, 17), label: "Saturday 11am" };
const slotC: TimeOption = { key: "c", start: Date.UTC(2026, 9, 11, 18), end: Date.UTC(2026, 9, 11, 20), label: "Sunday 2pm" };

describe("a whole-offer rejection said as neither/none is good, or both/all are bad", () => {
  test("declines a multi-slot partner plan", () => {
    for (const offered of [[slotA, slotB], [slotA, slotB, slotC]]) {
      for (const reply of [
        "neither is good for me",
        "sorry, neither is good for me",
        "none are good for me",
        "neither is bad",
        "both are bad for me",
        "all are no good",
        "those times are no good for me",
        "these options are not good",
      ]) {
        expect(parseFriendsPlanTimeReply(reply, offered), `${offered.length}:${reply}`).toEqual({ answer: "no", picks: [] });
      }
    }
  });

  test("a positive or counter reply is not read as that rejection", () => {
    expect(parseFriendsPlanTimeReply("both are good for me", [slotA, slotB]).answer).not.toBe("no");
    expect(parseFriendsPlanTimeReply("neither is good, how about Sunday?", [slotA, slotB])).toEqual({ answer: "unclear", picks: [] });
    expect(parseFriendsPlanTimeReply("he said neither is good for me", [slotA, slotB])).toEqual({ answer: "unclear", picks: [] });
  });
});
