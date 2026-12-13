import { describe, expect, test } from "vitest";
import { CLASS_CATEGORY, FITTED_CATEGORIES, RELAY_CLASSES, THRESHOLD_GRID } from "../src/relayClefFit.ts";

describe("relay clef fit tables freeze", () => {
  test("the classes, category map, fitted categories and grid are frozen", () => {
    for (const table of [RELAY_CLASSES, CLASS_CATEGORY, FITTED_CATEGORIES, THRESHOLD_GRID]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(() => (FITTED_CATEGORIES as string[]).push("minor_signal")).toThrow();
    expect(CLASS_CATEGORY.scam).toBe("scam");
  });
});
