import { describe, expect, test } from "vitest";
import { AUTOMATED_STAGES, STAGES } from "../src/apps/peon/metrics.ts";

describe("sim-peon-stages-freeze", () => {
  test("sim-peon-stages-freeze", () => {
    expect(Object.isFrozen(STAGES)).toBe(true); expect(Object.isFrozen(AUTOMATED_STAGES)).toBe(true); expect(() => { (STAGES as unknown as string[]).push("hired|offered"); }).toThrow();
    expect(STAGES.length).toBe(6); expect(AUTOMATED_STAGES).toEqual(["offered|assessed"]);
  });
});
