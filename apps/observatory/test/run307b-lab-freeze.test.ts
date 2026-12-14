import { describe, expect, test } from "vitest";
import { LAB_ARMS, LAB_ENV_KEYS, LAB_LIMITS } from "../src/lab.ts";

describe("lab arms/limits/env keys", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LAB_ARMS)).toBe(true);
    expect(Object.isFrozen(LAB_LIMITS)).toBe(true);
    expect(Object.isFrozen(LAB_ENV_KEYS)).toBe(true);
  });
});
