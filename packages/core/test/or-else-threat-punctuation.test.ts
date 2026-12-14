import { describe, expect, test } from "vitest";
import { hasOrElseThreat } from "../src/abuse.ts";

describe("or else threat punctuation", () => {
  test("punctuation before the consequence still reads as a threat", () => {
    for (const sample of [
      "Answer me or else, I'll hurt you",
      "Answer me or else: you'll regret this",
      "Answer me or else - I'll hurt you",
      "Answer me or else I'll hurt you",
      "Answer me or else.",
    ]) {
      expect(hasOrElseThreat(sample), sample).toBe(true);
    }
    for (const sample of [
      "We can meet Tuesday or else Wednesday works",
      "Reply when you can or else, I'll call you tomorrow",
      "The form asks for a name or else an email address",
    ]) {
      expect(hasOrElseThreat(sample), sample).toBe(false);
    }
  });
});
