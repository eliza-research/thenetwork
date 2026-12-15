import { describe, expect, test } from "vitest";
import { randomGroups } from "../src/planted.ts";

describe("sim-random-groups-negative-size", () => {
  test("sim-random-groups-negative-size", () => {
    { const groups = randomGroups([-1, 2], ["a", "b", "c", "d"] as never, 1); expect(groups.map((g) => g.length)).toEqual([0, 2]); expect(randomGroups([Number.NaN, 1], ["a", "b"] as never, 1).map((g) => g.length)).toEqual([0, 1]); }
    { expect(randomGroups([2, 1], ["a", "b", "c", "d"] as never, 1).map((g) => g.length)).toEqual([2, 1]); }
  });
});
