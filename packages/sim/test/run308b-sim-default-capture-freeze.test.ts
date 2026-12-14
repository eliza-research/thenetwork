import { describe, expect, test } from "vitest";
import { DEFAULT_CAPTURE } from "../src/plans.ts";

describe("default capture model", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_CAPTURE)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CAPTURE.checkIn)).toBe(true);
  });
});
