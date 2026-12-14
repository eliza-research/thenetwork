import { describe, expect, test } from "vitest";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

describe("net-friends-none-of-those-work", () => {
  test("net-friends-none-of-those-work", () => {
    const offered = [{ key: "a", start: 1000, end: 2000, label: "a" }, { key: "b", start: 3000, end: 4000, label: "b" }] as never;
    expect(parseFriendsPlanTimeReply("none of those work", offered)).toEqual({ answer: "no", picks: [] });
    expect(parseFriendsPlanTimeReply("none of those times work for me", offered).answer).toBe("no");
  });
});
