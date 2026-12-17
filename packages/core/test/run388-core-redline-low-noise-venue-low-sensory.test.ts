import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-noise-venue-low-sensory", () => {
  test("core-redline-low-noise-venue-low-sensory", () => {
    expect(extractMemberRedLines([], ["low_noise_venue"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["low_sensory"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
    expect(extractMemberRedLines([], ["not:low_sensory"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["low_sensory"]).lowWalking).toBe(false); expect(extractMemberRedLines([], ["low_sensory"]).wheelchairNeeded).toBe(false); expect(extractMemberRedLines([], ["dim_lighting"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["hearing_accessible"]).lowNoiseRequired).toBe(true);
  });
});
