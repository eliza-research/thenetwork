import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-cigar-hookah-free", () => {
  test("core-redline-cigar-hookah-free", () => {
    expect(extractMemberRedLines([], ["cigar_free"]).smokeFree).toBe(false); expect(extractMemberRedLines([], ["hookah_free"]).smokeFree).toBe(false);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false);
  });
});
