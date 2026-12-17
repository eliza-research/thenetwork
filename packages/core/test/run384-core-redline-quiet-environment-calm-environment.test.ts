import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-quiet-environment-calm-environment", () => {
  test("core-redline-quiet-environment-calm-environment", () => {
    expect(extractMemberRedLines([], ["quiet_environment"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["calm_environment"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["low_noise"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false);
  });
});
