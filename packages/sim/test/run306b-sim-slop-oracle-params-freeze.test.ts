import { describe, expect, test } from "vitest";
import { ORACLE_PARAMS } from "../src/apps/slop/oracle.ts";

describe("slop oracle params", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ORACLE_PARAMS)).toBe(true);
  });
});
