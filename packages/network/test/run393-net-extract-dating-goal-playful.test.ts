import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-playful", () => {
  test("net-extract-dating-goal-playful", () => {
    expect(validateUnderstood({ datingGoal: "playful" }).datingGoal).toBe("casual");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
