import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-hookup", () => {
  test("net-extract-dating-goal-hookup", () => {
    expect(validateUnderstood({ datingGoal: "hookup" }).datingGoal).toBe("casual");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
