import { describe, expect, test } from "vitest";
import { deadlineFor, timeoutFor } from "../src/llm.ts";

describe("LLM timeout hook values", () => {
  test("a non-finite or negative hook falls back like an invalid env value", () => {
    for (const timeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(timeoutFor({ env: {}, timeoutMs })).toBe(60_000);
      expect(deadlineFor({ env: {}, timeoutMs })).toBe(180_000);
    }
    expect(timeoutFor({ env: { LLM_TIMEOUT_MS: "5000" }, timeoutMs: Number.NaN })).toBe(5_000);
    for (const deadlineMs of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      expect(deadlineFor({ env: {}, deadlineMs })).toBe(180_000);
    }
  });

  test("zero still disables and a fractional value floors like the env value", () => {
    expect(timeoutFor({ env: {}, timeoutMs: 0 })).toBe(0);
    expect(deadlineFor({ env: {}, deadlineMs: 0 })).toBe(0);
    expect(timeoutFor({ env: {}, timeoutMs: 1_500.9 })).toBe(1_500);
    expect(timeoutFor({ env: {}, timeoutMs: 2_000 })).toBe(2_000);
  });
});
