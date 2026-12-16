import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sensory-friendly-no-loud-music", () => {
  test("core-redline-sensory-friendly-no-loud-music", () => {
    expect(extractMemberRedLines([], ["sensory_friendly"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["no_loud_music"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
