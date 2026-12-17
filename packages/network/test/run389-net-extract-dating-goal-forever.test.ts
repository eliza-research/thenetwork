import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-forever", () => {
  test("net-extract-dating-goal-forever", () => {
    expect(validateUnderstood({ datingGoal: "forever" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
