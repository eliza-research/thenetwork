import { describe, expect, test } from "vitest";
import { GENERATOR_NAMES, POST_SELECTION_JUDGE_DEFAULTS, withPostSelectionJudge } from "../src/config.ts";

describe("generator names and judge defaults are frozen", () => {
  test("rewriting the exports does not change the generator set or judge defaults", () => {
    expect(Object.isFrozen(GENERATOR_NAMES)).toBe(true);
    expect(Object.isFrozen(POST_SELECTION_JUDGE_DEFAULTS)).toBe(true);
    expect(() => { (GENERATOR_NAMES as string[]).push("evil_generator"); }).toThrow();
    expect(() => { (POST_SELECTION_JUDGE_DEFAULTS as { enabled: boolean }).enabled = false; }).toThrow();
    expect(GENERATOR_NAMES).not.toContain("evil_generator");
    const cfg = withPostSelectionJudge();
    expect(cfg.judge?.postSelection).toEqual({ enabled: true, minConfidence: 0.35, maxConfidence: 0.72, backups: 1 });
  });
});
