import { describe, expect, it } from "vitest";
import { classify } from "../src/classify.ts";

describe("ai_mentor: bare 'career' does not false-match", () => {
  it("does not classify 'I want an AI career' as ai_mentor", () => {
    const result = classify("I want an AI career");
    expect(result.desireId).not.toBe("ai_mentor");
  });
  it("still classifies 'AI mentor' correctly", () => {
    const result = classify("Looking for an AI mentor to help me learn machine learning");
    expect(result.desireId).toBe("ai_mentor");
  });
  it("still classifies 'mentorship in ML' correctly", () => {
    const result = classify("Seeking mentorship in ML from someone experienced");
    expect(result.desireId).toBe("ai_mentor");
  });
  it("still classifies 'AI career advice' correctly", () => {
    const result = classify("I want AI career advice");
    expect(result.desireId).toBe("ai_mentor");
  });
});