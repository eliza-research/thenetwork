import { describe, expect, test } from "vitest";
import { hierarchyCreditPm, tagSubsumes } from "../src/tags/relations.ts";

describe("core-tag-relations-unknown-self", () => {
  test("core-tag-relations-unknown-self", () => {
    expect(tagSubsumes("bogus:tag", "bogus:tag")).toBe(false); expect(hierarchyCreditPm("bogus:tag", "bogus:tag")).toBe(0);
    expect(tagSubsumes("interest:climbing", "interest:bouldering")).toBe(true); expect(hierarchyCreditPm("interest:climbing", "interest:climbing")).toBe(1000);
  });
});
