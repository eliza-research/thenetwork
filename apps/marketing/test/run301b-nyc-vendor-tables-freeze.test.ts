import { describe, expect, test } from "vitest";
import { NYC_LOCAL_PRINTERS, SELF_SERVICE_PLATFORMS, VETTED_NYC_AGENCIES } from "../src/nyc-seed.ts";

describe("NYC vendor tables freeze", () => {
  test("the agency, platform and printer tables are frozen", () => {
    for (const table of [VETTED_NYC_AGENCIES, SELF_SERVICE_PLATFORMS, NYC_LOCAL_PRINTERS]) {
      expect(Object.isFrozen(table)).toBe(true);
      if (table.length) expect(Object.isFrozen(table[0])).toBe(true);
    }
    expect(() => (VETTED_NYC_AGENCIES as unknown[]).push({})).toThrow();
  });
});
