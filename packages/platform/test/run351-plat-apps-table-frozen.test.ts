import { describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";

describe("plat-apps-table-frozen", () => {
  test("plat-apps-table-frozen", () => {
    expect(Object.isFrozen(APPS)).toBe(true);
    expect(APPS.slop.domain).toBe("slop.date");
  });
});
