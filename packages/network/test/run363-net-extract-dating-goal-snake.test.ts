import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-snake", () => {
  test("net-extract-dating-goal-snake", () => {
    expect(validateUnderstood({ dating_goal: "long_term" }).datingGoal).toBe("long_term");
  });
});
