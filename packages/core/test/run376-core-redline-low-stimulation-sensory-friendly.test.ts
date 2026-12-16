import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-stimulation-sensory-friendly", () => {
  test("core-redline-low-stimulation-sensory-friendly", () => {
    expect(extractMemberRedLines([], ["low_stimulation"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["sensory_friendly"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
