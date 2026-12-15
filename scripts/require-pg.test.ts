import { describe, expect, test } from "vitest";
import { requirePgEnabled } from "./require-pg.ts";

describe("require-pg guard switch", () => {
  test("common truthy spellings enable the guard instead of skipping it", () => {
    for (const value of ["1", " true ", "TRUE", "yes", "on"]) {
      expect(requirePgEnabled(value)).toBe(true);
    }
  });

  test("only an explicit off spelling disables the guard", () => {
    for (const value of [undefined, "", "  ", "0", " false ", "no", "off"]) {
      expect(requirePgEnabled(value)).toBe(false);
    }
  });
});
