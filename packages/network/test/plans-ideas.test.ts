import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("plans request reading", () => {
  test("reads an ideas-for-the-weekend plans ask as a plans request", () => {
    for (const sample of [
      "any ideas for this weekend?",
      "any ideas for tonight?",
      "got any ideas for this weekend?",
      "any suggestions for this weekend?",
      "any recommendations for the week?",
    ]) {
      const r = classify(sample);
      expect(r.kind, sample).toBe("plans_request");
    }
  });

  test("keeps non-plans ideas asks out of plans requests", () => {
    for (const sample of [
      "any ideas for a birthday gift?",
      "any ideas for my pitch?",
      "I have no ideas for this weekend",
      "any ideas for this week's grocery list?",
      "any recommendations for tonight's dinner recipe?",
      "any ideas for the weekend sale at my shop?",
      "any suggestions for the week ahead on my project plan?",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("plans_request");
    }
  });

  test("keeps a negated ideas statement out of plans requests", () => {
    for (const sample of [
      "don't have any ideas for tonight yet",
      "I don't have any ideas for tonight",
      "I'm not looking for any recommendations for this weekend",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("plans_request");
    }
  });

  test("keeps the plans asks it already reads", () => {
    for (const sample of [
      "anything fun this weekend?",
      "any plans tonight?",
      "what's happening this weekend?",
    ]) {
      expect(classify(sample).kind, sample).toBe("plans_request");
    }
  });
});
