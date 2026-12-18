import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-exclusive", () => {
  test("net-extract-dating-goal-exclusive", () => {
    expect(validateUnderstood({ loveGoal: "exclusive" }).loveGoal).toBe("long_term");
    expect(validateUnderstood({ loveGoal: "casual" }).loveGoal).toBe("casual");
  });
});
