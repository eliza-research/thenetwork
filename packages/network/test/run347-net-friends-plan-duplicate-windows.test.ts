import { describe, expect, test } from "vitest";
import { validFriendsPlanTimeWindows } from "../src/friends-plan-time-choice.ts";

describe("net-friends-plan-duplicate-windows", () => {
  test("net-friends-plan-duplicate-windows", () => {
    const w = { start: 1000, end: 2000 };
    expect(validFriendsPlanTimeWindows([w, { ...w }])).toBe(false);
    expect(validFriendsPlanTimeWindows([w, { start: 3000, end: 4000 }])).toBe(true);
  });
});
