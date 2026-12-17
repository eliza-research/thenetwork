import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-smoke-free-venue-smoke-free-space", () => {
  test("core-redline-smoke-free-venue-smoke-free-space", () => {
    expect(extractMemberRedLines([], ["smoke_free_venue"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["smoke_free_space"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false);
  });
});
