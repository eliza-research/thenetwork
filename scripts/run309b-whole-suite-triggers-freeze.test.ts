import { describe, expect, test } from "vitest";
import { wholeSuiteTriggers } from "./ci-triggers.ts";

describe("whole-suite CI triggers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(wholeSuiteTriggers)).toBe(true);
  });
});
