import { describe, expect, test } from "vitest";
import { complementsOf, descendantsOf, hardConflictsOf } from "../src/tags/relations.ts"; import { TAG_RELATIONS } from "../src/tags/relations.ts";

describe("core-tag-relations-copy", () => {
  test("core-tag-relations-copy", () => {
    const known = TAG_RELATIONS[0]!.from; const before = descendantsOf(known).size; (descendantsOf(known) as Set<string>).add("bogus:tag"); expect(descendantsOf(known).has("bogus:tag")).toBe(false); expect(descendantsOf(known).size).toBe(before); const edges = complementsOf(known) as unknown[]; edges.push({}); expect(complementsOf(known)).not.toContainEqual({}); expect(Array.isArray(hardConflictsOf(known))).toBe(true);
    expect(descendantsOf("nope:nope").size).toBe(0);
  });
});
