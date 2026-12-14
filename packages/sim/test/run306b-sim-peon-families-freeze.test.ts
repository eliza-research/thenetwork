import { describe, expect, test } from "vitest";
import { FAMILIES, FAMILY } from "../src/apps/peon/skills.ts";

describe("peon families", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FAMILIES)).toBe(true);
    expect(Object.isFrozen(FAMILIES[0])).toBe(true);
    expect(FAMILY.get(FAMILIES[0]!.id)).toBe(FAMILIES[0]);
    expect(() => (FAMILY as Map<string, unknown>).set("x", undefined)).toThrow(TypeError);
    expect(() => (FAMILY as Map<string, unknown>).clear()).toThrow(TypeError);
  });
});
