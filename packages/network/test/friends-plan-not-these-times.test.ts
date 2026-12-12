import { describe, expect, it } from "vitest";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

describe("not these times whole-offer rejection", () => {
  const offered: any[] = [
    { key: "a", start: 1000, end: 2000, label: "x" },
    { key: "b", start: 3000, end: 4000, label: "y" },
  ];
  it("reads not these times / both don't work as whole-offer no", () => {
    for (const body of ["not these times", "not those times", "both don't work", "both days don't work"]) {
      expect(parseFriendsPlanTimeReply(body, offered)).toEqual({ answer: "no", picks: [] });
    }
  });
});
