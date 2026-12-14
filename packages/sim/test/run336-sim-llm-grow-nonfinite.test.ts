import { describe, expect, test } from "vitest";
import { SIM_JSON_GROW } from "../src/llmGenerator.ts";

describe("sim-llm-grow-nonfinite", () => {
  test("sim-llm-grow-nonfinite", () => {
    expect(SIM_JSON_GROW(Number.NaN)).toBe(1200); expect(SIM_JSON_GROW(Number.POSITIVE_INFINITY)).toBe(1200); expect(SIM_JSON_GROW(0)).toBe(1200);
    expect(SIM_JSON_GROW(1200)).toBe(1800); expect(SIM_JSON_GROW(8000)).toBe(8000);
  });
});
