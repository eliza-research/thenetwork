import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-stimulation-quiet-venue", () => {
  test("core-redline-low-stimulation-quiet-venue", () => {
    expect(extractMemberRedLines([], ["low_stimulation"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["quiet_venue"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
