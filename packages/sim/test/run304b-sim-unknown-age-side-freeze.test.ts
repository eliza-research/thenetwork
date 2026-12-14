import { describe, expect, test } from "vitest";
import { ageSideOrUnknown, UNKNOWN_AGE_SIDE } from "../src/teen.ts";

describe("sim unknown age side freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(UNKNOWN_AGE_SIDE)).toBe(true);
    expect(() => (UNKNOWN_AGE_SIDE as { adult: boolean }).adult = true).toThrow();
    expect(ageSideOrUnknown(undefined).adult).toBe(false);
  });
});
