import { describe, expect, test } from "vitest";
import { RUBRIC_KEYS } from "../src/judgeDeep.ts";

describe("deep-rubric-freeze", () => {
  test("deep-rubric-freeze", () => {
    expect(Object.isFrozen(RUBRIC_KEYS)).toBe(true);
    expect(RUBRIC_KEYS).toHaveLength(9);
  });
});
