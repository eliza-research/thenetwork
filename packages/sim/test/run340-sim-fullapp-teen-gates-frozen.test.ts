import { describe, expect, test } from "vitest";
import { ALL_TEEN_GATE_NAMES } from "../src/fullAppTypes.ts";

describe("sim-fullapp-teen-gates-frozen", () => {
  test("sim-fullapp-teen-gates-frozen", () => {
    expect(Object.isFrozen(ALL_TEEN_GATE_NAMES)).toBe(true);
    expect(ALL_TEEN_GATE_NAMES).toContain("teen_adult_contact");
  });
});
