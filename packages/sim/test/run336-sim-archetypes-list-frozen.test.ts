import { describe, expect, test } from "vitest";
import { ALL_EXTERNAL_CITIZEN_ARCHETYPES } from "../src/fullAppTypes.ts";

describe("sim-archetypes-list-frozen", () => {
  test("sim-archetypes-list-frozen", () => {
    expect(Object.isFrozen(ALL_EXTERNAL_CITIZEN_ARCHETYPES)).toBe(true);
    expect(ALL_EXTERNAL_CITIZEN_ARCHETYPES).toContain("hard_stop_optout");
  });
});
