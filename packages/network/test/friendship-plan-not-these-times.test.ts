import { describe, expect, it } from "vitest";
import { parseFriendshipPlanTimeReply } from "../src/friendship-plan-time-choice.ts";

describe("not these times whole-offer rejection", () => {
  const offered = [
    { key: "a", start: 1000, end: 2000, label: "Saturday 7pm" },
    { key: "b", start: 3000, end: 4000, label: "Sunday 7pm" },
  ];
  it("reads not these times / both don't work as whole-offer no", () => {
    for (const body of ["not these times", "not those times", "both don't work", "both days don't work",
      "no time works", "no times work", "sorry, no time works", "no times work for me"]) {
      expect(parseFriendshipPlanTimeReply(body, offered)).toEqual({ answer: "no", picks: [] });
    }
  });

  it("avoids rejecting the full offer on a partial reply", () => {
    expect(parseFriendshipPlanTimeReply("Saturday doesn't work, Sunday does", offered)).toEqual({
      answer: "yes", picks: [{ start: 3000, end: 4000 }],
    });
    expect(parseFriendshipPlanTimeReply("not these times, what about tomorrow?", offered).answer).toBe("unclear");
    expect(parseFriendshipPlanTimeReply("no time works, what about tomorrow?", offered).answer).toBe("unclear");
  });
});
