import { describe, expect, test } from "vitest";
import { randomGroups } from "../src/planted.ts";

const POOL = ["m1", "m2", "m3", "m4", "m5", "m6"];

describe("randomGroups invalid sizes", () => {
  test("a negative, fractional, NaN or infinite size is skipped", () => {
    for (const sizes of [[2, -1, 2], [1.5, 1.5], [Number.NaN, 2], [Number.POSITIVE_INFINITY, 2]]) {
      const groups = randomGroups(sizes, POOL, "seed");
      const members = groups.flat();
      expect(new Set(members).size).toBe(members.length);
      expect(groups.every((g) => g.length >= 1)).toBe(true);
    }
    expect(randomGroups([2, -1, 2], POOL, "seed").map((g) => g.length)).toEqual([2, 2]);
  });

  test("ordinary sizes, a zero size and pool exhaustion are unchanged", () => {
    expect(randomGroups([2, 3], POOL, "seed").map((g) => g.length)).toEqual([2, 3]);
    expect(randomGroups([0, 2], POOL, "seed").map((g) => g.length)).toEqual([0, 2]);
    expect(randomGroups([4, 4], POOL, "seed").map((g) => g.length)).toEqual([4]);
  });
});
