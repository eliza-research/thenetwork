import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-settling", () => {
  test("net-extract-dating-goal-settling", () => {
    expect(validateUnderstood({ datingGoal: "settling" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
