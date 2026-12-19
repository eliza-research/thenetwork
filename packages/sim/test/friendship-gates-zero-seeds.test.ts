import { describe, expect, test } from "vitest";
import { hTeen, officialGates, teenGates } from "../src/apps/friendship/gates.ts";

describe("Friendship gates without any seed", () => {
  test("no official or teen gate passes on zero seeds", () => {
    const gates = [...officialGates([], [], []), ...teenGates([]), hTeen([])];
    expect(gates.length).toBeGreaterThan(0);
    expect(gates.filter((g) => g.pass)).toEqual([]);
  });
});
