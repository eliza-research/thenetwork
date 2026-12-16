import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vape-tobacco-free", () => {
  test("core-redline-vape-tobacco-free", () => {
    expect(extractMemberRedLines([], ["vape_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["no_vaping"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["tobacco_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["nicotine_free"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false);
  });
});
