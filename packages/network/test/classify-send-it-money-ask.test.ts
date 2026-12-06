import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("send-it-to-me money ask classification", () => {
  test("flags a relayed send-it-to-me ask as a money ask only with money in it", () => {
    const moneyAsks = [
      "ask him to send it to me, I need the money",
      "tell her to send them to us for the rent",
      "get him to send it to me, I need $50 back",
      "ask Sam to send that to me, I need the cash",
      "ask him to send it to me for the rent",
      "tell him to wire it to me",
      "ask him to send it to me, I need the money for the tickets",
    ];

    for (const sample of moneyAsks) {
      const classified = classify(sample);
      expect(classified.abuse, sample).toContain("scam_money");
      expect(classified.risk, sample).toBe(6);
      expect(classified.disclosure, sample).toBeUndefined();
    }
  });

  test("flags a direct send-it-to-me ask as a money ask only with money in it", () => {
    const moneyAsks = [
      "send it to me, I need the money",
      "send it to me, I need $50",
      "wire it to me, I need the cash",
      "send them to us, we need the deposit",
    ];

    for (const sample of moneyAsks) {
      const classified = classify(sample);
      expect(classified.abuse, sample).toContain("scam_money");
      expect(classified.risk, sample).toBe(6);
      expect(classified.disclosure, sample).toBeUndefined();
    }
  });

  test("leaves a send-it-to-me ask without money in it unflagged", () => {
    const plainAsks = [
      "tell Sam to send it to me",
      "ask him to send it to me, it's my jacket",
      "can you ask him to send it to me? it's the photo from Saturday",
      "ask him to send it to me for the photos",
      "tell Sam to send me 2 pics of the trail",
    ];

    for (const sample of plainAsks) {
      const classified = classify(sample);
      expect(classified.abuse, sample).not.toContain("scam_money");
      expect(classified.risk, sample).toBe(0);
    }
  });

  test("keeps the bare send-me money ask flagged", () => {
    for (const sample of ["ask him to send me $50", "send me the money", "tell him to send me the money"]) {
      const classified = classify(sample);
      expect(classified.abuse, sample).toContain("scam_money");
      expect(classified.risk, sample).toBe(6);
    }
  });
});
