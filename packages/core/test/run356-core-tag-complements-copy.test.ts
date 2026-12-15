import { describe, expect, test } from "vitest";
import { complementsOf } from "../src/tags/relations.ts";

describe("core-tag-complements-copy", () => {
  test("core-tag-complements-copy", () => {
    { const list = complementsOf("pet:has_dogs") as unknown[]; const before = list.length; list.length = 0; expect(complementsOf("pet:has_dogs").length).toBe(before); expect(before).toBeGreaterThan(0); }
    { expect(complementsOf("pet:has_dogs").some((e) => e.dst === "pet:likes_dogs")).toBe(true); }
  });
});
