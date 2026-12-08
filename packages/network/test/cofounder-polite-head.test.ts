import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("cofounder goal with a polite head", () => {
  test("affirms a thanks-headed ask to find a cofounder", () => {
    for (const sample of [
      "thanks, find me a cofounder for my startup",
      "thank you, find me a cofounder for my startup",
      "thanks, find me a technical cofounder",
      "thanks, help me find a cofounder for my company",
      "thx, find me a cofounder for my startup",
      "thanks so much, find me a cofounder for my startup",
      "thanks, can you find me a cofounder for my startup",
      "thanks! find me a cofounder for my startup",
      "thanks. find me a cofounder for my startup",
      "thanks — find me a cofounder for my startup",
    ]) {
      expect(classify(sample).kind, sample).toBe("cofounder_goal");
      expect(classify(sample).cofounderAffirmed, sample).toBe(true);
    }
  });

  test("affirms a thanks-headed statement of the goal", () => {
    for (const sample of [
      "thanks, I want a cofounder for my startup",
      "thank you, I want a cofounder for my startup",
      "thanks, I'm looking for a cofounder for my startup",
    ]) {
      expect(classify(sample).kind, sample).toBe("cofounder_goal");
      expect(classify(sample).cofounderAffirmed, sample).toBe(true);
    }
  });

  test("a polite head does not affirm a refusal, a condition or another person's goal", () => {
    for (const sample of [
      "thanks, I'm not looking for a cofounder",
      "thanks! I'm not looking for a cofounder",
      "thanks, I want a cofounder if we launch",
      "thanks, find me a cofounder for my startup, or not",
      "thanks, I want a cofounder for my startup, never mind",
      "thanks, my friend is looking for a cofounder",
    ]) {
      expect(classify(sample).cofounderAffirmed, sample).toBe(false);
    }
  });
});
