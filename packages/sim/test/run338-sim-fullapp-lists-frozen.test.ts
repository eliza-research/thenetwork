import { describe, expect, test } from "vitest";
import { CORE_TWIN_SERVICES, FULL_APP_SIM_APPS } from "../src/fullAppSim.ts";

describe("sim-fullapp-lists-frozen", () => {
  test("sim-fullapp-lists-frozen", () => {
    expect(Object.isFrozen(FULL_APP_SIM_APPS)).toBe(true); expect(Object.isFrozen(CORE_TWIN_SERVICES)).toBe(true);
    expect(FULL_APP_SIM_APPS).toContain("ntwrk"); expect(CORE_TWIN_SERVICES).toContain("llm");
  });
});
