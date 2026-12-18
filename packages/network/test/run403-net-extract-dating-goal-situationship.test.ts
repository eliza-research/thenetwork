import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-situationship", () => {
  test("net-extract-dating-goal-situationship", () => {
    expect(validateUnderstood({ loveGoal: "situationship" }).loveGoal).toBe("casual");
    expect(validateUnderstood({ loveGoal: "casual" }).loveGoal).toBe("casual");
  });
});
