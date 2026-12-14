import { describe, expect, test } from "vitest";
import { READBACK_FIELDS, SLOP_ONBOARD_QUESTIONS } from "../src/packs/dating/onboard.ts";

describe("dating readback fields and onboarding questions", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(READBACK_FIELDS)).toBe(true);
    expect(Object.isFrozen(SLOP_ONBOARD_QUESTIONS)).toBe(true);
    expect(Object.isFrozen(SLOP_ONBOARD_QUESTIONS.slop_age)).toBe(true);
  });
});
