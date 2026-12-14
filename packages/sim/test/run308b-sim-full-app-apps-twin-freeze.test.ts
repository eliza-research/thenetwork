import { describe, expect, test } from "vitest";
import { ALL_TWENTY_NETWORKS, CORE_TWIN_SERVICES, FULL_APP_SIM_APPS } from "../src/fullAppSim.ts";

describe("full-app sim apps/networks/twin services", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FULL_APP_SIM_APPS)).toBe(true);
    expect(Object.isFrozen(ALL_TWENTY_NETWORKS)).toBe(true);
    expect(Object.isFrozen(CORE_TWIN_SERVICES)).toBe(true);
  });
});
