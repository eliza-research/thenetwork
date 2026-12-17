import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-no-perfume-scent-free-venue", () => {
  test("core-redline-no-perfume-scent-free-venue", () => {
    expect(extractMemberRedLines([], ["no_perfume"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["scent_free_venue"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["quiet_only"]).lowNoiseRequired).toBe(true); expect(extractMemberRedLines([], ["not:no_perfume"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["coffee"]).lowNoiseRequired).toBe(false); expect(extractMemberRedLines([], ["no_perfume"]).lowWalking).toBe(false);
  });
});
