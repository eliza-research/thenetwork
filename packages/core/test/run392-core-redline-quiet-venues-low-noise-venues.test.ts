import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-quiet-venues-low-noise-venues", () => {
  test("core-redline-quiet-venues-low-noise-venues", () => {
    expect(extractMemberRedLines([], ["quiet_venues"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["low_noise_venues"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["not:quiet_venues"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["quiet_venues"]).smokeFree).toBe(false);
  });
});
