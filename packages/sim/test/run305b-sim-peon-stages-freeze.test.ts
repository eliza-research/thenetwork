import { describe, expect, test } from "vitest";
import { AUTOMATED_STAGES, STAGES } from "../src/apps/peon/metrics.ts";

describe("peon stages", () => {
  test("cannot be mutated through the export", () => {
    expect(STAGES).toContain("offered|assessed");
    expect(Object.isFrozen(STAGES)).toBe(true);
    expect(Object.isFrozen(AUTOMATED_STAGES)).toBe(true);
    expect(() => (STAGES as unknown as string[]).push("x")).toThrow(TypeError);
    expect(() => (AUTOMATED_STAGES as string[]).push("hired|active" as never)).toThrow(TypeError);
  });
});
