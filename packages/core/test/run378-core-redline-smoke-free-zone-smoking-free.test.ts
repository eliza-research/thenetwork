import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-smoke-free-zone-smoking-free", () => {
  test("core-redline-smoke-free-zone-smoking-free", () => {
    expect(extractMemberRedLines([], ["smoke_free_zone"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["smoking_free"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false);
  });
});
