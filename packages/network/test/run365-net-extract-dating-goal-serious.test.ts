import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-serious", () => {
  test("net-extract-dating-goal-serious", () => {
    expect(validateUnderstood({ datingGoal: "serious" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
