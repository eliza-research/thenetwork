import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("people request reading", () => {
  test("reads a looking-to-meet people ask as a people request", () => {
    for (const sample of [
      "looking to meet new people",
      "I'm looking to meet new people",
      "looking to meet people",
      "I'm looking to meet new people in Brooklyn",
      "I'm looking to meet someone around Greenpoint",
    ]) {
      const r = classify(sample);
      expect(r.kind, sample).toBe("people_request");
    }
  });

  test("keeps a deadline and a negated ask out of people requests", () => {
    for (const sample of [
      "looking to meet the deadline",
      "I'm not looking to meet anyone right now",
      "I'm not looking to meet new people right now",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("people_request");
    }
  });

  test("keeps asks that are not the sender's own present people ask out", () => {
    for (const sample of [
      "My sister is looking to meet new people, can she join?",
      "looking for folks to fill out my survey",
      "we're looking to meet someone from your team about the invoice",
      "I was looking to meet people but honestly I'm too busy now",
      "looking for others' opinions on my resume",
      "looking to meet someone's expectations at work",
      "looking to meet someone to talk about the contract",
      "looking to meet someone for coffee to talk about the contract",
      "I'm looking to meet someone at the bank tomorrow about my loan",
      "looking to meet someone in person to hand over the keys",
      "looking for some people in my building who took my package",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("people_request");
    }
  });

  test("reads a looking-to-meet ask with a social tail as a people request", () => {
    for (const sample of [
      "looking to meet new people for coffee",
      "looking to meet people for hiking",
      "I'm looking to meet new people to hang out with",
      "looking to meet someone to grab coffee",
      "I'm looking to meet new people in Brooklyn for coffee",
    ]) {
      const r = classify(sample);
      expect(r.kind, sample).toBe("people_request");
    }
  });

  test("keeps the people asks it already reads", () => {
    for (const sample of [
      "I want to meet new people",
      "looking for someone to hang out with",
      "looking to meet new friends",
    ]) {
      expect(classify(sample).kind, sample).toBe("people_request");
    }
  });
});
