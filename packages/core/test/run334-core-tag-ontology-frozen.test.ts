import { describe, expect, test } from "vitest";
import { TAG_BY_ID, TAG_INT_BY_ID, TAG_ONTOLOGY, getTagNode } from "../src/tags/ontology.ts";

describe("core-tag-ontology-frozen", () => {
  test("core-tag-ontology-frozen", () => {
    expect(Object.isFrozen(TAG_ONTOLOGY)).toBe(true); const node = getTagNode(TAG_ONTOLOGY[0]!.id)!; expect(Object.isFrozen(node)).toBe(true);
    expect(() => { (getTagNode(TAG_ONTOLOGY[0]!.id) as { teenAllowed: boolean }).teenAllowed = !TAG_ONTOLOGY[0]!.teenAllowed; }).toThrow(); expect(() => (TAG_BY_ID as Map<string, unknown>).set("x:y", null)).toThrow(); expect(() => (TAG_BY_ID as Map<string, unknown>).delete(TAG_ONTOLOGY[0]!.id)).toThrow(); expect(() => (TAG_INT_BY_ID as Map<string, number>).clear()).toThrow(); expect(TAG_BY_ID.get(TAG_ONTOLOGY[0]!.id)).toBe(TAG_ONTOLOGY[0]);
  });
});
