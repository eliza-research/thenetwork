import { describe, expect, test } from "vitest";
import { officialGates, trackedGates } from "../src/apps/career/gates.ts";

describe("Career gates without any seed", () => {
  test("no official or tracked gate passes on zero seeds", () => {
    const gates = [...officialGates([], []), ...trackedGates([])];
    expect(gates.length).toBeGreaterThan(0);
    expect(gates.filter((g) => g.pass)).toEqual([]);
  });
});
