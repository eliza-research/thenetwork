import { describe, expect, test } from "vitest";
import { ADVERSARIAL_KINDS, ARCHETYPE_MIX } from "../src/generator.ts";

describe("archetype mix/adversarial kinds", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ARCHETYPE_MIX)).toBe(true);
    expect(Object.isFrozen(ADVERSARIAL_KINDS)).toBe(true);
  });
});
