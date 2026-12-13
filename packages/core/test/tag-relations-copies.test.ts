import { describe, expect, test } from "vitest";
import { ancestorsOf, complementsOf, descendantsOf, hardConflictsOf } from "../src/tags/relations.ts";
describe("tag relation getters return copies", () => {
  test("mutating a returned list/set does not corrupt later reads", () => {
    const anc = ancestorsOf("interest:bouldering") as { tagId: string }[];
    const before = anc.length;
    anc.push({ tagId: "interest:fake" });
    expect(ancestorsOf("interest:bouldering")).toHaveLength(before);
    const desc = descendantsOf("interest:outdoors") as Set<string>;
    desc.add("interest:fake");
    expect(descendantsOf("interest:outdoors").has("interest:fake")).toBe(false);
    const comp = complementsOf("pet:has_dogs") as unknown[];
    const compBefore = comp.length;
    comp.length = 0;
    expect(complementsOf("pet:has_dogs")).toHaveLength(compBefore);
    expect(hardConflictsOf("lifestyle:smokes").length).toBeGreaterThan(0);
  });
});
