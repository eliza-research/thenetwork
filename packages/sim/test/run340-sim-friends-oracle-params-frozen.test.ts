import { describe, expect, test } from "vitest";
import { ORACLE_PARAMS, REPORT_P } from "../src/apps/friends/oracle.ts";

describe("sim-friends-oracle-params-frozen", () => {
  test("sim-friends-oracle-params-frozen", () => {
    expect(Object.isFrozen(ORACLE_PARAMS)).toBe(true); expect(Object.isFrozen(ORACLE_PARAMS.hall)).toBe(true); expect(Object.isFrozen(REPORT_P)).toBe(true);
    expect(ORACLE_PARAMS.good).toBeGreaterThan(0);
  });
});
