import { describe, expect, test } from "vitest";
import { AUDIT } from "../src/apps/peon/audit.ts";

describe("peon audit thresholds", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(AUDIT)).toBe(true);
    expect(() => { (AUDIT as { maxRatio: number }).maxRatio = 99; }).toThrow(TypeError);
  });
});
