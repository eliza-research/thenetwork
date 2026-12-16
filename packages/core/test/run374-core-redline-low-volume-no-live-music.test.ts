import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-volume-no-live-music", () => {
  test("core-redline-low-volume-no-live-music", () => {
    expect(extractMemberRedLines([], ["low_volume"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["no_live_music"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
