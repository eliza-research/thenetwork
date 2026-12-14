import { describe, expect, test } from "vitest";
import { ORACLE_PARAMS, REPORT_P } from "../src/apps/friends/oracle.ts";

describe("friends oracle params/report rates", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ORACLE_PARAMS)).toBe(true);
    expect(Object.isFrozen(ORACLE_PARAMS.hall)).toBe(true);
    expect(Object.isFrozen(REPORT_P)).toBe(true);
  });
});
