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
      "any recommendations for this weekend in Greenpoint?",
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
      "any ideas for this weekend with my kids' homework?",
      "any ideas for the week in the office?",
      "any ideas for tonight? I need to write a toast",
      "any suggestions for the week, please, on my resume?",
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

  test("keeps a real ask next to a negated ideas clause", () => {
    expect(classify("no ideas lol, any plans this weekend?").kind).toBe("plans_request");
    expect(classify("I don't have ideas for dinner but I want to meet new people").kind).toBe("people_request");
  });

  test("reads plans asks for next weekend, tomorrow and this coming weekend", () => {
    for (const sample of [
      "any ideas for next weekend?",
      "any ideas for tomorrow?",
      "any ideas for this coming weekend?",
      "any suggestions for next weekend?",
      "any recommendations for tomorrow?",
      "any ideas for next weekend in Brooklyn?",
      "any ideas for next week?",
      "plans for next weekend?",
      "plans next weekend?",
      "plans this coming weekend?",
      "plans for this coming weekend?",
      "hey, plans for this coming weekend?",
      "plans for tomorrow?",
      "plans tomorrow?",
      "plans for next week?",
      "Plans tomorrow?",
      "hey, plans tomorrow?",
      "so, plans for next weekend?",
    ]) {
      const r = classify(sample);
      expect(r.kind, sample).toBe("plans_request");
    }
  });

  test("keeps a negated ideas statement for the new time words out of plans requests", () => {
    for (const sample of [
      "I don't have any ideas for next weekend",
      "I don't have any ideas for tomorrow",
      "don't have any ideas for this coming weekend yet",
      "I'm not looking for any recommendations for next weekend",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("plans_request");
    }
  });

  test("keeps statements about the member's own plans out of plans requests", () => {
    for (const sample of [
      "I have plans tomorrow",
      "I have plans tomorrow night",
      "no plans next weekend lol",
      "my plans for next weekend fell through",
      "my plans for tomorrow got cancelled",
      "can't meet, I have plans tomorrow",
      "Sorry, plans tomorrow",
      "can't, plans tomorrow",
      "Nope. Plans next weekend.",
      "busy, plans this coming weekend",
      "No thanks, plans for tomorrow.",
      "plans for tomorrow, anyone free?",
      "does Sam have plans tomorrow?",
      "I have plans tomorrow?",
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

  test("reads 'the coming week/weekend' and 'this coming' going-on asks as plans requests", () => {
    for (const sample of [
      "what's going on this coming week?",
      "what's going on this coming weekend?",
      "plans for the coming weekend?",
      "plans for the coming week?",
      "any ideas for the coming week?",
      "any ideas for the coming weekend?",
      "any suggestions for the coming week?",
    ]) {
      expect(classify(sample).kind, sample).toBe("plans_request");
    }
  });

  test("keeps negated 'the coming week' ideas asks out of plans requests", () => {
    for (const sample of [
      "don't have any ideas for the coming week yet",
      "I don't have any ideas for the coming weekend",
      "any ideas for the coming week's grocery list?",
      "plans for the coming weekend sale at my shop?",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("plans_request");
    }
  });
});
