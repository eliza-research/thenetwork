import { describe, expect, test } from "vitest";
import { randomGroups } from "../src/planted.ts";

describe("sim-random-groups-sizes", () => {
  test("sim-random-groups-sizes", () => {
    const groups = randomGroups([2.9, -1, 1], ["a", "b", "c", "d"], 7);
    expect(groups.map(g => g.length)).toEqual([2, 0, 1]);
    expect(new Set(groups.flat()).size).toBe(groups.flat().length);
  });
});
