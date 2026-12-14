import { describe, expect, test } from "vitest";
import { SIM_PHASE_DAY_BUDGET } from "../src/fullAppSim.ts";

describe("full-app sim phase day budget", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SIM_PHASE_DAY_BUDGET)).toBe(true);
  });
});
