import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("cofounder goal affirmation", () => {
  test("affirms an own goal whose cofounder description contains a negation", () => {
    for (const sample of [
      "I want a cofounder who is not technical",
      "I want a cofounder for my startup, not a side project",
      "I want a cofounder who never gives up",
      "Find me a cofounder who is not technical",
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
    ]) {
      expect(classify(sample).cofounderAffirmed, sample).toBe(false);
    }
  });
});
