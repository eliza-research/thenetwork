import { describe, expect, test } from "vitest";
import { classifyStructuredTags } from "../src/classify.ts";
describe("classifyStructuredTags lane spelling", () => {
  test("case", () => {
    const tags = classifyStructuredTags("I love bouldering", { lane: " friend " as never });
    expect(tags.map(t => t.tagId)).toContain("interest:bouldering");
    const canonical = classifyStructuredTags("I love bouldering", { lane: "Friend" });
    expect(tags.map(t => t.tagId)).toEqual(canonical.map(t => t.tagId));
  });
});
