import { describe, expect, it } from "vitest";
import type { TimeOption } from "@thenetwork/core";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

const slotA: TimeOption = { key: "a", start: Date.UTC(2026, 9, 8, 23), end: Date.UTC(2026, 9, 9, 1), label: "Thursday 7pm" };
const slotB: TimeOption = { key: "b", start: Date.UTC(2026, 9, 10, 15), end: Date.UTC(2026, 9, 10, 17), label: "Saturday 11am" };
const slotC: TimeOption = { key: "c", start: Date.UTC(2026, 9, 11, 18), end: Date.UTC(2026, 9, 11, 20), label: "Sunday 2pm" };

describe("friends-plan suit/fit whole-offer rejection", () => {
  it("declines the whole offer when no offered time suits or fits, like \"neither works\"", () => {
    for (const offered of [[slotA, slotB], [slotA, slotB, slotC]]) {
      for (const reply of [
        "neither suits me",
        "sorry, neither suits me",
        "neither really suits me",
        "neither of those suits me",
        "neither time suits me",
        "thanks, but neither fits",
        "none suit me",
        "none fits",
        "those don't suit me",
        "those times don't suit me",
        "these don't fit me",
        "those don't fit my schedule",
        "both don't suit me",
        "both options don't suit me",
        "all don't suit me",
        "all of them don't suit me",
      ]) {
        expect(parseFriendsPlanTimeReply(reply, offered), `${offered.length}:${reply}`).toEqual({ answer: "no", picks: [] });
      }
    }
  });

  it("keeps third-party and counter-proposal suit/fit replies unclear", () => {
    for (const reply of [
      "neither suits him",
      "he said neither suits me",
      "neither suits me, how about Sunday?",
      "both don't suit him",
    ]) {
      expect(parseFriendsPlanTimeReply(reply, [slotA, slotB]), reply).toEqual({ answer: "unclear", picks: [] });
    }
  });
});
