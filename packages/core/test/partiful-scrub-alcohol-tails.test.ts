import { describe, expect, test } from "vitest";
import { scrubPartifulTelecomCopy } from "../src/externalEvents.ts";
describe("scrubPartifulTelecomCopy alcohol tails", () => {
  test("champagne/margarita/ale forms are scrubbed like wine", () => {
    for (const s of ["champagne brunch", "margaritas tonight", "hard cider social", "craft ale tasting", "distillery tour", "winery visit", "sports bar hangout"]) {
      expect(scrubPartifulTelecomCopy(s).text, s).not.toBe(s);
      expect(scrubPartifulTelecomCopy(s).scrubbedTerms).toContain("alcohol");
    }
    expect(scrubPartifulTelecomCopy("wine night").text).toBe("refreshments night");
  });
  test("control: coffee copy is untouched", () => {
    expect(scrubPartifulTelecomCopy("coffee and a walk").text).toBe("coffee and a walk");
  });
});
