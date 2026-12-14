import { describe, expect, test } from "vitest";
import { TAG_ONTOLOGY, getTagNode } from "../src/tags/ontology.ts";

describe("core-tag-ontology-frozen", () => {
  test("core-tag-ontology-frozen", () => {
    expect(Object.isFrozen(TAG_ONTOLOGY)).toBe(true); const node = getTagNode(TAG_ONTOLOGY[0]!.id)!; expect(Object.isFrozen(node)).toBe(true);
    expect(() => { (getTagNode(TAG_ONTOLOGY[0]!.id) as { teenAllowed: boolean }).teenAllowed = !TAG_ONTOLOGY[0]!.teenAllowed; }).toThrow();
  });
});
