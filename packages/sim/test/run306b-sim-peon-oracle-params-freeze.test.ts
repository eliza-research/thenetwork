import { describe, expect, test } from "vitest";
import { ORACLE_PARAMS } from "../src/apps/peon/oracle.ts";

describe("peon oracle params", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ORACLE_PARAMS)).toBe(true);
  });
});
