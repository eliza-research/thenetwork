import { describe, expect, test } from "vitest";
import { connectionTypeForIntent, objectivesFor } from "../src/packs/network/taxonomy.ts";
describe("taxonomy category case", () => {
  test("a capitalised romance category is the romance category", () => {
    expect(objectivesFor("anything", undefined, "Romance").map(o => o.id)).toEqual(["dating"]);
    expect(connectionTypeForIntent({ objective: "x", category: "Professional" })).toBe("work_hiring");
  });
});
