import { describe, expect, test } from "vitest";
import { STACK_IMPORT_PATTERNS } from "../../eslint.ts";

describe("vibestack stack import patterns", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(STACK_IMPORT_PATTERNS)).toBe(true);
    expect(Object.isFrozen(STACK_IMPORT_PATTERNS[0])).toBe(true);
  });
});
