import { describe, expect, test } from "bun:test";
import { classify } from "../src/classify.ts";

describe("people request reading", () => {
  test("reads a looking-to-meet people ask as a people request", () => {
    for (const sample of [
      "looking to meet new people",
      "I'm looking to meet new people",
      "looking to meet people",
      "I'm looking to meet new people in Brooklyn",
    ]) {
      const r = classify(sample);
      expect(r.kind, sample).toBe("people_request");
    }
  });

  test("keeps a deadline and a negated ask out of people requests", () => {
    for (const sample of [
      "looking to meet the deadline",
      "I'm not looking to meet anyone right now",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("people_request");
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
