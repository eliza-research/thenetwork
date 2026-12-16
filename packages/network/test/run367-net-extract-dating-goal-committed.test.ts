import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-committed", () => {
  test("net-extract-dating-goal-committed", () => {
    expect(validateUnderstood({ datingGoal: "committed" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
