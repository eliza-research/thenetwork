import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("cofounder goal affirmation", () => {
  test("affirms an own goal whose cofounder description contains a negation", () => {
    for (const sample of [
      "I want a cofounder who is not technical",
      "I want a cofounder for my startup, not a side project",
      "I want a cofounder who never gives up",
      "Find me a cofounder who is not technical",
      "I want a cofounder who knows sales, not marketing",
      "I want a cofounder who can code, not just talk",
      "I want a cofounder for my startup, not a part-time helper",
      "I want a cofounder for my startup, not a one-time advisor",
      "I want a cofounder for my startup, not an employee",
      "I want a cofounder for my startup, not a freelancer",
      "I want a cofounder for my startup, not a contractor",
      "I want a cofounder for my startup, not a hobby",
      "I want a cofounder for my startup, not an advisor",
      "I want a cofounder for my startup, not an investor",
      "I want a cofounder who knows sales, not design",
    ]) {
      expect(classify(sample).cofounderAffirmed, sample).toBe(true);
    }
  });

  test("affirms a polite thanks-headed or thanks-tailed goal", () => {
    for (const sample of [
      "thanks, find me a cofounder",
      "thank you, find me a cofounder",
      "thanks so much, find me a cofounder",
      "thx, find me a cofounder",
      "thanks! find me a cofounder",
      "thanks. find me a cofounder",
      "thanks — find me a cofounder",
      "thanks, help me find a cofounder",
      "thanks, find me a technical cofounder",
      "thanks, I'm looking for a cofounder",
      "thank you, I want a cofounder",
      "thanks, I want a cofounder for my startup",
      "thanks, I need a cofounder",
      "thanks, find me a cofounder who is not technical",
      "find me a cofounder, thanks",
      "I'm looking for a cofounder, thanks",
      "I want a cofounder, thank you so much",
    ]) {
      expect(classify(sample).cofounderAffirmed, sample).toBe(true);
    }
  });

  test("still refuses negated and conditional goals", () => {
    for (const sample of [
      "I'm not looking for a cofounder",
      "I want a cofounder if we launch",
      "I want a cofounder for my startup if we launch",
      "I want a cofounder unless things change",
      "My friend is looking for a cofounder",
      "I want a cofounder for my startup, never mind",
      "I want a cofounder for my startup but not right now",
      "I need a cofounder for my startup, not anymore",
      "I'm looking for a cofounder for my startup, not really",
      "I would like to find a cofounder for my company, no longer though",
      "I want a cofounder for my startup but I do not have time",
      "Find me a cofounder for my startup, or not",
      "I want a cofounder who is not technical, never mind",
      "I want a cofounder who knows sales, not anymore",
      "I want a cofounder who knows sales, not right now",
      "I want a cofounder who knows sales, not really",
      "I want a cofounder who knows sales, no longer though",
      "Find me a cofounder who knows sales, not now",
      "I want a cofounder for my startup, not a priority anymore",
      "I want a cofounder for my startup, not a good time though",
      "I want a cofounder for my startup, not a must",
      "I want a cofounder for my startup, not a real goal",
      "I want a cofounder for my startup, not a focus for me",
      "I want a cofounder for my startup, not a thing I need",
      "I want a cofounder for my startup, not a good idea",
      "I want a cofounder who knows sales, not a must",
      "I want a cofounder for my startup, not a part-time priority right now",
      "I want a cofounder for my startup, not a part-time goal anymore",
      "I want a cofounder for my startup, not a part-time thing I need right now",
      "I want a cofounder for my startup, not a side project I care about anymore",
    ]) {
      expect(classify(sample).cofounderAffirmed, sample).toBe(false);
    }
  });

  test("still refuses polite negated, conditional, and third-person goals", () => {
    for (const sample of [
      "thanks, find me a cofounder if we launch",
      "thanks, I'm not looking for a cofounder",
      "thanks, I want a cofounder unless things change",
      "My friend is looking for a cofounder, thanks",
      "thanks, find me a cofounder, or not",
    ]) {
      expect(classify(sample).cofounderAffirmed, sample).toBe(false);
    }
  });
});
