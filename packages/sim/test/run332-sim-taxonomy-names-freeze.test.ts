import { describe, expect, test } from "vitest";
import { FIRST_NAMES, LAST_NAMES } from "../src/taxonomy.ts";

describe("sim-taxonomy-names-freeze", () => {
  test("sim-taxonomy-names-freeze", () => {
    expect(Object.isFrozen(FIRST_NAMES)).toBe(true); expect(Object.isFrozen(LAST_NAMES)).toBe(true); expect(() => (FIRST_NAMES as string[]).push("Zzz")).toThrow();
    expect(FIRST_NAMES[0]).toBe("Maya"); expect(LAST_NAMES[0]).toBe("Okafor");
  });
});
