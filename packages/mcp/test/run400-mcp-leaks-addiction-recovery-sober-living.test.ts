import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-addiction-recovery-sober-living", () => {
  test("mcp-leaks-addiction-recovery-sober-living", () => {
    expect(outputLeaks("a note about addiction recovery here")).not.toEqual([]);
    expect(outputLeaks("a note about sober living here")).not.toEqual([]);
    expect(outputLeaks("a note about addiction-recovery here")).not.toEqual([]);
    expect(outputLeaks("a note about addiction_recovery here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
