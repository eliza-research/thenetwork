import { describe, expect, test } from "vitest";
import { FLAG_REASONS, JUDGE_VERDICTS, VERDICT_NAME, VERDICT_OF_NAME } from "../src/reviewJudge.ts";

describe("review judge verdict/reason freeze", () => {
  test("the verdict/reason lists and name maps are frozen", () => {
    expect(Object.isFrozen(JUDGE_VERDICTS)).toBe(true);
    expect(Object.isFrozen(FLAG_REASONS)).toBe(true);
    expect(Object.isFrozen(VERDICT_NAME)).toBe(true);
    expect(Object.isFrozen(VERDICT_OF_NAME)).toBe(true);
    expect(() => (FLAG_REASONS as unknown as string[]).length = 0).toThrow();
    expect(VERDICT_NAME.JudgeFlags).toBe("flag");
    expect(VERDICT_OF_NAME.flag).toBe("JudgeFlags");
  });
});
