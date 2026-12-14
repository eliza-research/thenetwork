import { describe, expect, test } from "vitest";
import { DATING_ENGINE_CONFIG, DATING_ENGINE_DEFAULTS, datingPack } from "../src/packs/dating/index.ts";

describe("dating engine config, defaults and pack", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DATING_ENGINE_CONFIG)).toBe(true);
    expect(Object.isFrozen(DATING_ENGINE_CONFIG.cities)).toBe(true);
    expect(Object.isFrozen(DATING_ENGINE_CONFIG.budgets)).toBe(true);
    expect(Object.isFrozen(DATING_ENGINE_CONFIG.budgets.normal)).toBe(true);
    expect(Object.isFrozen(DATING_ENGINE_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(datingPack)).toBe(true);
  });
});
