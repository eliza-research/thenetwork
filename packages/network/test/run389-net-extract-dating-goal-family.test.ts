import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-family", () => {
  test("net-extract-dating-goal-family", () => {
    expect(validateUnderstood({ datingGoal: "family" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
    expect(validateUnderstood({ datingGoal: "start a family" }).datingGoal).toBe("long_term"); expect(validateUnderstood({ datingGoal: "family-oriented" }).datingGoal).toBe("long_term"); expect(() => validateUnderstood({ datingGoal: "whatever" })).toThrow("bad_dating_goal");
  });
});
