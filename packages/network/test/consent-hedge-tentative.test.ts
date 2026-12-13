import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";
describe("consentOf tentative hedges", () => {
  test("tentative phrasings are hedged, a plain yes still affirms", () => {
    expect(consentOf("tentatively yes")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("pencilled in for Thursday")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("provisionally yes")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("yes")).toEqual({ answer: "yes", why: "affirm" });
  });
});
