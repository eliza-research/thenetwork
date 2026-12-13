import { describe, expect, test } from "vitest";
import { ALL_CITIZEN_ARCHETYPES } from "../src/services/citizens.ts";

describe("citizen archetypes freeze", () => {
  test("the archetype list is frozen", () => {
    expect(Object.isFrozen(ALL_CITIZEN_ARCHETYPES)).toBe(true);
    expect(() => (ALL_CITIZEN_ARCHETYPES as string[]).length = 0).toThrow();
    expect(ALL_CITIZEN_ARCHETYPES).toContain("underage_minor_13_17");
  });
});
