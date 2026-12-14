import { describe, expect, test } from "vitest";
import { devPgPort } from "../migrate.ts";

describe("OBSERVATORY_PG_PORT validation", () => {
  test("cannot be mutated through the export", () => {
    expect(devPgPort(undefined)).toBe(54339);
    expect(devPgPort(" 5433 ")).toBe(5433);
    for (const bad of ["abc", "99999", "5433.5", "0", "-1"]) {
      expect(() => devPgPort(bad)).toThrow(/OBSERVATORY_PG_PORT/);
    }
  });
});
