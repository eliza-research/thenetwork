import { describe, expect, test } from "vitest";
import { scrubFacet, scrubText } from "../src/scrub.ts";
describe("scrubText on a malformed payload", () => {
  test("a non-string text scrubs to empty, not a crash", () => {
    expect(scrubText({} as never, false)).toBe("");
    expect(scrubText(["maya@example.com"] as never, false)).toBe("");
    expect(scrubText(7 as never, false)).toBe("");
    expect(scrubText(undefined as never, false)).toBe("");
  });
  test("a malformed facet value scrubs to empty", () => {
    expect(scrubFacet({ value: {} } as never, false).value).toBe("");
  });
  test("well-formed text still scrubs", () => {
    expect(scrubText("hi (ref abc)", false)).toBe("hi (ref [private])");
  });
});
