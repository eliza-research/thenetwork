import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-calm-venue-hearing-loop", () => {
  test("core-redline-calm-venue-hearing-loop", () => {
    expect(extractMemberRedLines([], ["calm_venue"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["hearing_loop"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
