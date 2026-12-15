import { describe, expect, test } from "vitest";
import { AGE_BUCKETS, JOURNEY_CHANNELS, SPEAKING_STYLES } from "../src/journeys/cast.ts";

describe("sim-journeys-cast-lists-frozen", () => {
  test("sim-journeys-cast-lists-frozen", () => {
    expect(Object.isFrozen(JOURNEY_CHANNELS)).toBe(true); expect(Object.isFrozen(AGE_BUCKETS)).toBe(true); expect(Object.isFrozen(SPEAKING_STYLES)).toBe(true);
    expect(JOURNEY_CHANNELS).toContain("imessage_direct");
  });
});
