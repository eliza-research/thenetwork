import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-smokefree-nonsmoker", () => {
  test("core-redline-smokefree-nonsmoker", () => {
    expect(extractMemberRedLines([], ["smokefree"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["nonsmoker"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false);
  });
});
