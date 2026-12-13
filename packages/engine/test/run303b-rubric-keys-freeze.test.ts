import { describe, expect, test } from "vitest";
import { RUBRIC_KEYS } from "../src/judgeDeep.ts";

describe("rubric keys freeze", () => {
  test("the rubric key list is frozen", () => {
    expect(Object.isFrozen(RUBRIC_KEYS)).toBe(true);
    expect(() => (RUBRIC_KEYS as unknown as string[]).length = 0).toThrow();
    expect(RUBRIC_KEYS).toContain("risk_safety");
  });
});
