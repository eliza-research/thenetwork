import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-spouse", () => {
  test("net-extract-dating-goal-spouse", () => {
    expect(validateUnderstood({ datingGoal: "spouse" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
