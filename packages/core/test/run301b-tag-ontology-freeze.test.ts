import { describe, expect, test } from "vitest";
import { TAG_BY_ID, TAG_ONTOLOGY } from "../src/tags/ontology.ts";

describe("TAG_ONTOLOGY freeze", () => {
  test("the ontology and its nodes are frozen", () => {
    expect(Object.isFrozen(TAG_ONTOLOGY)).toBe(true);
    expect(Object.isFrozen(TAG_ONTOLOGY[0])).toBe(true);
    expect(() => (TAG_ONTOLOGY[0] as { teenAllowed: boolean }).teenAllowed = true).toThrow();
    expect(TAG_BY_ID.get(TAG_ONTOLOGY[0]!.id)).toBe(TAG_ONTOLOGY[0]);
  });
});
