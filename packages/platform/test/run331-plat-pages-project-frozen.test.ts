import { describe, expect, test } from "vitest";
import { PAGES_PROJECT } from "../src/apps.ts";

describe("plat-pages-project-frozen", () => {
  test("plat-pages-project-frozen", () => {
    expect(Object.isFrozen(PAGES_PROJECT)).toBe(true);
    expect(PAGES_PROJECT.slop).toBe("slop-date");
  });
});
