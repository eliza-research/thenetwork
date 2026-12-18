import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-noise-events-quiet-meetups", () => {
  test("core-redline-low-noise-events-quiet-meetups", () => {
    expect(extractMemberRedLines([], ["low_noise_events"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["quiet_meetups"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["not:low_noise_events"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["low_noise_events"]).smokeFree).toBe(false);
    expect(extractMemberRedLines([], ["low-noise-events"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["quiet meetups"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["not:low-noise-events"]).lowNoiseRequired).toBe(false);
  });
});
