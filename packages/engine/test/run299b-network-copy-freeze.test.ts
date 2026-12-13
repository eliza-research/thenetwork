import { describe, expect, test } from "vitest";
import { ASK_QUESTIONS, CATEGORY_LABEL, GENERIC_ACTIVITY, KIND_PHRASE } from "../src/packs/network/copy.ts";

describe("network copy freeze", () => {
  test("copy tables are frozen", () => {
    for (const table of [CATEGORY_LABEL, KIND_PHRASE, ASK_QUESTIONS, GENERIC_ACTIVITY]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(() => (CATEGORY_LABEL as { romance: string }).romance = "x").toThrow();
    expect(CATEGORY_LABEL.romance).toBe("a dinner introduction");
  });
});
