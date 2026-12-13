import { describe, expect, test } from "vitest";
import { RELAY_CLEF_CATEGORIES, RELAY_CLEF_CONTEXT, RELAY_CLEF_FEATURES, RELAY_CLEF_HIGH_RISK, RELAY_CLEF_MODES, RELAY_CLEF_QUESTIONS } from "../src/relayClef.ts";

describe("relay clef bank freeze", () => {
  test("the categories, questions, features, modes and context are frozen", () => {
    for (const table of [RELAY_CLEF_CATEGORIES, RELAY_CLEF_HIGH_RISK, RELAY_CLEF_QUESTIONS, RELAY_CLEF_QUESTIONS.money, RELAY_CLEF_FEATURES, RELAY_CLEF_MODES, RELAY_CLEF_CONTEXT]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(() => (RELAY_CLEF_HIGH_RISK as string[]).length = 0).toThrow();
    expect(RELAY_CLEF_HIGH_RISK).toContain("minor_signal");
    expect(RELAY_CLEF_CONTEXT.messages).toBe(4);
  });
});
