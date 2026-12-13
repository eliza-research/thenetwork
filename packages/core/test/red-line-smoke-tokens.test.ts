import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines smoke-free tokens", () => {
  it("reads the joined spellings like the underscored ones", () => {
    expect(extractMemberRedLines([], ["nonsmoker"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smokefree"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["non-smoker"]).smokeFree).toBe(true);
  });
  it("controls: a smoker token does not set smoke-free", () => {
    expect(extractMemberRedLines([], ["smoker"]).smokeFree).toBe(false);
  });
});
