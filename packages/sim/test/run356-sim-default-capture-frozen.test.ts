import { describe, expect, test } from "vitest";
import { DEFAULT_CAPTURE } from "../src/plans.ts";

describe("sim-default-capture-frozen", () => {
  test("sim-default-capture-frozen", () => {
    { expect(Object.isFrozen(DEFAULT_CAPTURE)).toBe(true); expect(Object.isFrozen(DEFAULT_CAPTURE.checkIn)).toBe(true); }
    { expect(DEFAULT_CAPTURE.recall).toBe(0.8); expect(DEFAULT_CAPTURE.checkIn.base).toBe(0.25); }
  });
});
