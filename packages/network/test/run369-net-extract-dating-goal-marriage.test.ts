import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-marriage", () => {
  test("net-extract-dating-goal-marriage", () => {
    expect(validateUnderstood({ datingGoal: "marriage" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
