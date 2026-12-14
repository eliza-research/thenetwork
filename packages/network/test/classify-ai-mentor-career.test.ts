import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

describe("ai_mentor want extraction", () => {
  test("wanting an AI/ML career is not wanting a mentor", () => {
    for (const sample of [
      "I want to switch to an AI career",
      "I want an AI career",
      "I'm looking for an ML career",
      "I want a machine learning career",
    ]) {
      expect(extractProfile(sample).desireIds, sample).not.toContain("ai_mentor");
    }
  });

  test("still reads genuine mentorship and career-advice asks", () => {
    for (const sample of [
      "I want a mentor in AI",
      "I'm looking for an AI mentor",
      "I want career advice from someone senior in ML",
      "I want AI career advice",
      "I want advice on my AI career",
    ]) {
      expect(extractProfile(sample).desireIds, sample).toContain("ai_mentor");
    }
  });
});
