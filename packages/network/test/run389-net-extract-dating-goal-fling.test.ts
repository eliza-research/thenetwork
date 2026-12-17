import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-fling", () => {
  test("net-extract-dating-goal-fling", () => {
    expect(validateUnderstood({ datingGoal: "fling" }).datingGoal).toBe("casual");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
