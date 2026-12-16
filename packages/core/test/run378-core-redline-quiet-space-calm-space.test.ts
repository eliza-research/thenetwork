import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-quiet-space-calm-space", () => {
  test("core-redline-quiet-space-calm-space", () => {
    expect(extractMemberRedLines([], ["quiet_space"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["calm_space"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
