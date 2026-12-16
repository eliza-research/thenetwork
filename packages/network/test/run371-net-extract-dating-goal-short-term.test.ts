import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-short-term", () => {
  test("net-extract-dating-goal-short-term", () => {
    expect(validateUnderstood({ datingGoal: "short term" }).datingGoal).toBe("casual");
    expect(validateUnderstood({ datingGoal: "long_term" }).datingGoal).toBe("long_term");
  });
});
