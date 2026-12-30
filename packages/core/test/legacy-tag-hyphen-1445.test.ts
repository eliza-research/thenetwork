import { describe, expect, it } from "vitest";
import { canonicalizeLegacyTag } from "../src/tags/canonicalize.ts";

describe("canonicalizeLegacyTag hyphenated spellings", () => {
  it("reads a hyphenated legacy tag as the tag it names", () => {
    expect(canonicalizeLegacyTag("strict-sober")).toBe("lifestyle:strict_sober");
    expect(canonicalizeLegacyTag("non-drinker")).toBe("lifestyle:non_drinker");
    expect(canonicalizeLegacyTag("gluten-free")).toBe("lifestyle:gluten_free");
    expect(canonicalizeLegacyTag("love:goal:long-term")).toBe("love_preference:long_term");
  });
  it("keeps the underscore spelling and still refuses unknown tags", () => {
    expect(canonicalizeLegacyTag("strict_sober")).toBe("lifestyle:strict_sober");
    expect(canonicalizeLegacyTag("not-a-real-tag")).toBeNull();
  });
});
