import { describe, expect, test } from "vitest";
import { ASK_QUESTIONS, CATEGORY_LABEL, GENERIC_ACTIVITY, KIND_PHRASE } from "../src/packs/network/copy.ts";

describe("eng-network-copy-tables-frozen", () => {
  test("eng-network-copy-tables-frozen", () => {
    expect(Object.isFrozen(CATEGORY_LABEL)).toBe(true);
    expect(Object.isFrozen(GENERIC_ACTIVITY)).toBe(true);
    expect(Object.isFrozen(KIND_PHRASE)).toBe(true);
    expect(CATEGORY_LABEL.social).toBe("a social introduction");
    expect(Object.isFrozen(ASK_QUESTIONS)).toBe(true);
    expect(ASK_QUESTIONS.romance_prefs).toContain("what age range feels right?");
  });
});
