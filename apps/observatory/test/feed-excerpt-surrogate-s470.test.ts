import { describe, expect, test } from "vitest";
import { feedExcerpt } from "../src/projector.ts";

describe("feed excerpt cap", () => {
  test("a character outside the BMP at the cap is not cut in half", () => {
    expect(feedExcerpt(`${"a".repeat(89)}\u{1F600}tail`, 90)).toBe("a".repeat(89));
    expect(feedExcerpt(`${"a".repeat(199)}\u{1F600}tail`, 200)).toBe("a".repeat(199));
  });
  test("short text and a whole character inside the cap are kept", () => {
    expect(feedExcerpt("hello", 90)).toBe("hello");
    expect(feedExcerpt(`hi \u{1F600}`, 90)).toBe("hi \u{1F600}");
  });
});
