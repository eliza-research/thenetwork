import { describe, expect, test } from "vitest";
import { ORACLE_PARAMS } from "../src/apps/peon/oracle.ts";

describe("sim-peon-oracle-params-frozen", () => {
  test("sim-peon-oracle-params-frozen", () => {
    expect(Object.isFrozen(ORACLE_PARAMS)).toBe(true);
    expect(ORACLE_PARAMS.offerBar).toBe(0.5);
  });
});
