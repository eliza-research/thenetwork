import { describe, expect, test } from "vitest";
import { DEFAULT_SIM_R2_BUCKETS } from "../src/twin-env.ts";

describe("default sim R2 buckets", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_SIM_R2_BUCKETS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SIM_R2_BUCKETS.photos)).toBe(true);
    expect(() => { (DEFAULT_SIM_R2_BUCKETS.photos as { bucket: string }).bucket = "x"; }).toThrow(TypeError);
  });
});
