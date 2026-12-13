import { describe, expect, test } from "vitest";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

const slotA = { key: "a", start: 1000, end: 2000, label: "Sat" } as never;
const slotB = { key: "b", start: 3000, end: 4000, label: "Sun" } as never;

describe("friends plan whole-offer rejection", () => {
  test("can't do any of those declines", () => {
    expect(parseFriendsPlanTimeReply("I can't do any of those", [slotA, slotB])).toEqual({ answer: "no", picks: [] });
    expect(parseFriendsPlanTimeReply("can't do either of those times", [slotA, slotB]).answer).toBe("no");
    expect(parseFriendsPlanTimeReply("none of those work", [slotA, slotB]).answer).toBe("no");
  });
});
