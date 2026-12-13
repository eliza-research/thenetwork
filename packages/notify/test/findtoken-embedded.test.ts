import { describe, expect, it } from "vitest";
import { findToken } from "../src/tokens.ts";
describe("findToken boundaries", () => {
  it("ignores a token-shaped tail of a longer code", () => {
    expect(findToken("code X-T-7F3K9Q here")).toBeUndefined();
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("update _T-7F3K9Q_ please")).toBe("T-7F3K9Q");
  });
});
