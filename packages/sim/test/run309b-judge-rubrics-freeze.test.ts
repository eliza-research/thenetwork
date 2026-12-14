import { describe, expect, test } from "vitest";
import { RUBRICS } from "../src/judge/llmJudges.ts";

describe("sim judge rubrics", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(RUBRICS)).toBe(true);
  });
});
