import { describe, expect, test } from "vitest";
import { connectionTypeForIntent, connectionTypeForObjective, isPersonalGrowth, objectivesFor } from "../src/packs/network/taxonomy.ts";
describe("objective category normalisation", () => {
  test("padded and capitalised category and id resolve", () => {
    expect(objectivesFor("anything", undefined, " Romance ")[0]?.id).toBe("dating");
    expect(connectionTypeForObjective(" Dating ")).toBe("dating");
    expect(connectionTypeForIntent({ objective: "quarterly planning", category: " Professional " })).toBe("work_hiring");
    expect(isPersonalGrowth({ category: " Growth ", objective: "learn piano" })).toBe(true);
  });
});
