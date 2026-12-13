import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";
describe("consentOf scheduling conflict", () => {
  test("a scheduling conflict refuses, a plain yes still affirms", () => {
    expect(consentOf("sorry, I have a scheduling conflict")).toEqual({ answer: "no", why: "refusal" });
    expect(consentOf("I have a conflict that day")).toEqual({ answer: "no", why: "refusal" });
    expect(consentOf("yes")).toEqual({ answer: "yes", why: "affirm" });
  });
});
