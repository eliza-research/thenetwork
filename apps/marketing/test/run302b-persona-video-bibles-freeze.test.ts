import { describe, expect, test } from "vitest";
import { PERSONA_VIDEO_BIBLES } from "../src/video-factory.ts";

describe("persona video bibles freeze", () => {
  test("the bibles and their safety rules are frozen", () => {
    expect(Object.isFrozen(PERSONA_VIDEO_BIBLES)).toBe(true);
    expect(Object.isFrozen(PERSONA_VIDEO_BIBLES.chadwick)).toBe(true);
    expect(Object.isFrozen(PERSONA_VIDEO_BIBLES.chadwick.safetyRules)).toBe(true);
    expect(() => (PERSONA_VIDEO_BIBLES.chadwick.safetyRules as string[]).length = 0).toThrow();
    expect(PERSONA_VIDEO_BIBLES.chadwick.safetyRules.length).toBeGreaterThan(0);
  });
});
