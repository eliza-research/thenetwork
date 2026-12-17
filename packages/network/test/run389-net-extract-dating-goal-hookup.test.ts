import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-hookup", () => {
  test("net-extract-dating-goal-hookup", () => {
    expect(validateUnderstood({ datingGoal: "hookup" }).datingGoal).toBe("casual");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
    expect(validateUnderstood({ datingGoal: "hook-up" }).datingGoal).toBe("casual"); expect(validateUnderstood({ datingGoal: "hookups" }).datingGoal).toBe("casual"); expect(validateUnderstood({ datingGoal: " Hookup " }).datingGoal).toBe("casual"); expect(() => validateUnderstood({ datingGoal: "whatever" })).toThrow("bad_dating_goal");
  });
});
