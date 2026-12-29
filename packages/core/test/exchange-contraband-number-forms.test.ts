import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("exchange contraband number forms", () => {
  test("plural and singular forms of listed contraband nouns are blocked like the listed form", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["Selling two switchblades", "weapons_firearms"],
      ["Tasers and silencers for sale", "weapons_firearms"],
      ["Selling ghost guns", "weapons_firearms"],
      ["Two glocks, cash only", "weapons_firearms"],
      ["Edible for sale, $20", "controlled_substances"],
      ["Shroom for sale", "controlled_substances"],
      ["Stolen bikes, cheap", "stolen_or_counterfeit"],
      ["Replica rolexes for sale", "stolen_or_counterfeit"],
      ["Looking for sugar daddies", "adult_sexual_services"],
      ["Gift cards payment only", "financial_scam"],
      ["Selling prescription med", "prescription_medical"],
      ["Selling edible gummies, $20", "controlled_substances"],
      ["Selling pill, cheap", "controlled_substances"],
    ];
    for (const [text, reason] of cases) {
      const result = checkExchangeContraband(text);
      expect(result.ok, text).toBe(false);
      expect(result.reasons, text).toContain(reason);
    }
  });

  test("ordinary listings stay clean", () => {
    const clean = [
      "Selling a bike, a phone and a laptop",
      "Edible flowers for sale at the market stall",
      "Gift card for sale, $25 value",
      "Selling edible cake toppers",
      "Buying edible arrangements",
      "Selling edible plants",
    ];
    for (const text of clean) {
      expect(checkExchangeContraband(text).ok, text).toBe(true);
    }
  });
});
