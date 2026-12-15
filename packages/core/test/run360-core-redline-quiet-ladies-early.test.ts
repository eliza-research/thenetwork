import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-quiet-ladies-early", () => {
  test("core-redline-quiet-ladies-early", () => {
    { expect(extractMemberRedLines([], ["sensory_friendly"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["noise_sensitive"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["ladies_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["girls_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["early_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["no_nightlife"]).daytimeOnly).toBe(true); }
    { expect(extractMemberRedLines([], ["quiet_only"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["coffee"]).womenOnly).toBe(false); }
  });
});
