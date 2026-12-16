import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-longterm", () => {
  test("net-extract-dating-goal-longterm", () => {
    expect(validateUnderstood({ datingGoal: "longterm" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
