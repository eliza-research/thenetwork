import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("plans request reading", () => {
  test("reads a going-on plans ask with a time word as a plans request", () => {
    for (const sample of [
      "what's going on this weekend?",
      "anything going on tonight?",
      "what's going on tonight?",
      "anything going on this week?",
    ]) {
      const r = classify(sample);
      expect(r.kind, sample).toBe("plans_request");
      expect(r.category, sample).toBe("events");
    }
  });

  test("keeps a going-on status question out of plans", () => {
    for (const sample of [
      "what's going on with my match?",
      "what's going on with you?",
      "what's going on?",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("plans_request");
    }
  });

  test("keeps the plans asks it already reads", () => {
    for (const sample of [
      "what's on this weekend?",
      "what's happening tonight?",
      "anything fun this weekend?",
      "any plans tonight?",
    ]) {
      expect(classify(sample).kind, sample).toBe("plans_request");
    }
  });
});
