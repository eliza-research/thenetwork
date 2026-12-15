import { describe, expect, test } from "vitest";
import { descendantsOf } from "../src/tags/relations.ts";

describe("core-tag-descendants-copy", () => {
  test("core-tag-descendants-copy", () => {
    { const set = descendantsOf("interest:climbing") as Set<string>; set.add("bogus:x"); expect(descendantsOf("interest:climbing").has("bogus:x")).toBe(false); }
    { expect(descendantsOf("interest:climbing").has("interest:bouldering")).toBe(true); }
  });
});
