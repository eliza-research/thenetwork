import { describe, expect, test } from "vitest";
import { HierarchicalGcraLimiter } from "../src/pacing/gcra.ts";

describe("core-gcra-prune-nan", () => {
  test("core-gcra-prune-nan", () => {
    const lim = new HierarchicalGcraLimiter({ clock: { now: () => 200_000_000 }, initialTats: { "org:global": 0 } });
    expect(lim.prune(NaN)).toBe(1);
  });
});
