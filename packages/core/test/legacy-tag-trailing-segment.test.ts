import { describe, expect, test } from "vitest";
import { canonicalizeLegacyTag } from "../src/tags/canonicalize.ts";

describe("canonicalizeLegacyTag trailing segments", () => {
  test("a trailing segment is not silently dropped", () => {
    expect(canonicalizeLegacyTag("career:skill:software_eng:extra")).toBeNull();
    expect(canonicalizeLegacyTag("career:must:software_eng:extra")).toBeNull();
  });

  test("the exact legacy forms still canonicalise", () => {
    expect(canonicalizeLegacyTag("career:skill:software_eng")).toBe("skill:software_eng");
    expect(canonicalizeLegacyTag("career:nice:software_eng")).toBe("skill:software_eng");
  });
});
