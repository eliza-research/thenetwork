import { describe, expect, test } from "vitest";
import { TAG_BY_ID, TAG_INT_BY_ID } from "../src/tags/ontology.ts";

describe("tag by-id maps", () => {
  test("cannot be mutated through the export", () => {
    expect(TAG_BY_ID.size).toBeGreaterThan(0);
    expect(TAG_INT_BY_ID.size).toBe(TAG_BY_ID.size);
    expect(() => (TAG_BY_ID as Map<string, unknown>).set("x", {})).toThrow(TypeError);
    expect(() => (TAG_INT_BY_ID as Map<string, number>).clear()).toThrow(TypeError);
  });
});
