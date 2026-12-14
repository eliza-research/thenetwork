import { describe, expect, test } from "vitest";
import { REVIEW_BLOCK_ERRORS, SAFETY_ERRORS } from "../src/sources/source.ts";

describe("observatory review/safety errors freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(REVIEW_BLOCK_ERRORS)).toBe(true);
    expect(Object.isFrozen(SAFETY_ERRORS)).toBe(true);
    expect(() => (SAFETY_ERRORS as Record<string, string>).record_minor = "cleared").toThrow();
    expect(SAFETY_ERRORS.record_minor).toContain("under 18");
    expect(REVIEW_BLOCK_ERRORS.participant_minor).toContain("under 18");
  });
});
