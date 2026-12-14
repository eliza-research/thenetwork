import { describe, expect, test } from "vitest";
import { CLEF_FEATURES, CLEF_MODEL_IDS, CLEF_PRICE_PER_M_INPUT, CLEF_QUESTIONS } from "../src/packs/dating/clef.ts";

describe("dating Clef models/prices/questions/features", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CLEF_MODEL_IDS)).toBe(true);
    expect(Object.isFrozen(CLEF_PRICE_PER_M_INPUT)).toBe(true);
    expect(Object.isFrozen(CLEF_QUESTIONS)).toBe(true);
    expect(Object.isFrozen(CLEF_QUESTIONS["gate.one_adult"])).toBe(true);
    expect(Object.isFrozen(CLEF_FEATURES)).toBe(true);
  });
});
