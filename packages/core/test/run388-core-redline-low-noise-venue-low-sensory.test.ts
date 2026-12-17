import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-noise-venue-low-sensory", () => {
  test("core-redline-low-noise-venue-low-sensory", () => {
    expect(extractMemberRedLines([], ["low_noise_venue"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["low_sensory"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
