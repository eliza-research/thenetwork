import { describe, expect, test } from "vitest";
import { TAG_BY_ID, TAG_INT_BY_ID, TAG_ONTOLOGY } from "../src/tags/ontology.ts";

describe("tag by-id lookup maps are immutable", () => {
  test("entries cannot be added, replaced or removed through the exports", () => {
    const first = TAG_ONTOLOGY[0]!;
    expect(() => (TAG_BY_ID as Map<string, unknown>).delete(first.id)).toThrow();
    expect(() => (TAG_INT_BY_ID as Map<string, number>).set(first.id, 9999)).toThrow();
    expect(TAG_BY_ID.get(first.id)).toBe(first);
    expect(TAG_INT_BY_ID.get(first.id)).toBe(first.intId);
  });
});
