import { describe, expect, test } from "vitest";
import { canonicalizeLegacyTag } from "../src/tags/canonicalize.ts";

describe("canonicalizeLegacyTag trailing segments", () => {
  test("a trailing segment is not silently dropped", () => {
    expect(canonicalizeLegacyTag("peon:skill:software_eng:extra")).toBeNull();
    expect(canonicalizeLegacyTag("business:must:software_eng:extra")).toBeNull();
  });

  test("the exact legacy forms still canonicalise", () => {
    expect(canonicalizeLegacyTag("peon:skill:software_eng")).toBe("skill:software_eng");
    expect(canonicalizeLegacyTag("business:nice:software_eng")).toBe("skill:software_eng");
  });
});
