import { describe, expect, test } from "vitest";
import { DEFAULT_CANARY_THRESHOLDS } from "./canary-controller.ts";

describe("default canary thresholds", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_CANARY_THRESHOLDS)).toBe(true);
  });
});
