import { describe, expect, test } from "vitest";
import { APP_KEYWORDS } from "../src/apps.ts";

describe("plat-app-keywords-frozen", () => {
  test("plat-app-keywords-frozen", () => {
    expect(Object.isFrozen(APP_KEYWORDS)).toBe(true);
    expect(Object.isFrozen(APP_KEYWORDS.slop)).toBe(true);
    expect(APP_KEYWORDS.slop).toContain("slop");
  });
});
