import { describe, expect, test } from "vitest";
import { getTagNode, isKnownTagId } from "../src/tags/ontology.ts";
describe("tag id lookup spelling", () => {
  test("padded and capitalised ids resolve", () => {
    expect(isKnownTagId(" interest:bouldering ")).toBe(true);
    expect(isKnownTagId("Interest:Bouldering")).toBe(true);
    expect(getTagNode(" Interest:Bouldering ")?.id).toBe("interest:bouldering");
    expect(isKnownTagId("interest:nope")).toBe(false);
  });
});
