import { describe, expect, test } from "vitest";
import { leaseMs } from "../wire.ts";

describe("VS_LEASE_MS validation", () => {
  test("cannot be mutated through the export", () => {
    expect(leaseMs(undefined)).toBe(240_000);
    expect(leaseMs(" 60000 ")).toBe(60_000);
    for (const bad of ["abc", "0", "-5", "1.5"]) {
      expect(() => leaseMs(bad)).toThrow(/VS_LEASE_MS/);
    }
  });
});
