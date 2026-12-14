import { describe, expect, test } from "vitest";
import { REVIEW_BLOCK_ERRORS, SAFETY_ERRORS } from "../src/sources/source.ts";

describe("review-block/safety errors", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(REVIEW_BLOCK_ERRORS)).toBe(true);
    expect(Object.isFrozen(SAFETY_ERRORS)).toBe(true);
  });
});
