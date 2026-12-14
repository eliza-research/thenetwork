import { describe, expect, test } from "vitest";
import { AGE_BUCKETS, JOURNEY_CHANNELS, SPEAKING_STYLES } from "../src/journeys/cast.ts";

describe("sim journey cast freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(JOURNEY_CHANNELS)).toBe(true);
    expect(Object.isFrozen(AGE_BUCKETS)).toBe(true);
    expect(Object.isFrozen(SPEAKING_STYLES)).toBe(true);
    expect(() => (AGE_BUCKETS as string[]).length = 0).toThrow();
    expect(AGE_BUCKETS).toContain("13-17");
  });
});
