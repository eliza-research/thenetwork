import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-dating-goal-soulmate", () => {
  test("net-extract-dating-goal-soulmate", () => {
    expect(validateUnderstood({ datingGoal: "soulmate" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "casual" }).datingGoal).toBe("casual");
  });
});
