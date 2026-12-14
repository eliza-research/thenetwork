import { describe, expect, test } from "vitest";
import { ALL_EXTERNAL_CITIZEN_ARCHETYPES, ALL_TEEN_GATE_NAMES } from "../src/fullAppTypes.ts";

describe("external archetypes/teen gate names", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ALL_EXTERNAL_CITIZEN_ARCHETYPES)).toBe(true);
    expect(Object.isFrozen(ALL_TEEN_GATE_NAMES)).toBe(true);
  });
});
