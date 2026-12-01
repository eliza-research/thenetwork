import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

// spec/cofounderIntent.md, "Save only the current member's own affirmative goal": a negation inside
// the description of the wanted cofounder does not negate the member's own goal.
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
    ]) {
      expect(classify(sample).cofounderAffirmed, sample).toBe(false);
    }
  });
});
