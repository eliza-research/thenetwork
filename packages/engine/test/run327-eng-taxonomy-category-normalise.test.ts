import { describe, expect, test } from "vitest";
import { objectivesFor } from "../src/packs/network/taxonomy.ts";

describe("eng-taxonomy-category-normalise", () => {
  test("eng-taxonomy-category-normalise", () => {
    expect(objectivesFor("anything", undefined, " Romance ").map(o => o.id)).toEqual(["dating"]); expect(objectivesFor("anything", undefined, "ROMANCE").map(o => o.id)).toEqual(["dating"]);
    expect(objectivesFor("anything", undefined, "professional").map(o => o.id)).not.toContain("dating");
  });
});
