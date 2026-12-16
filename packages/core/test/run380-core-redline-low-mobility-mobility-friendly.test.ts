import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-mobility-mobility-friendly", () => {
  test("core-redline-low-mobility-mobility-friendly", () => {
    expect(extractMemberRedLines([], ["low_mobility"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["mobility_friendly"]).lowWalking).toBe(true);
    expect(extractMemberRedLines([], ["low_walking"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowWalking).toBe(false);
  });
});
