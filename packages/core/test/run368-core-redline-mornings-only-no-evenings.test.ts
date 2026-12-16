import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-mornings-only-no-evenings", () => {
  test("core-redline-mornings-only-no-evenings", () => {
    expect(extractMemberRedLines([], ["mornings_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["no_evenings"]).daytimeOnly).toBe(true);
    expect(extractMemberRedLines([], ["daytime_only"]).daytimeOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).daytimeOnly).toBe(false);
  });
});
