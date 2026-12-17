import { describe, expect, test } from "vitest";
import { slotOverlapScore } from "../src/scoring.ts";
import type { MemberId } from "@thenetwork/core";
import type { World } from "../src/world.ts";

const facet = (memberId: string, tag: string) => ({
  memberId, kind: "availability_pattern", tags: [tag], value: tag, scope: "global",
});
const world = {
  pack: { id: "ntwrk" }, now: 1_700_000_000_000,
  input: { facets: [facet("a", "free:mon am"), facet("b", "free:tue am")] },
  canonical: (id: string) => id,
} as unknown as World;
const id = (s: string) => s as MemberId;

describe("slotOverlapScore distinct members", () => {
  test("the same member twice is not a perfect overlap", () => {
    expect(slotOverlapScore(world, [id("a"), id("a")])).toBeUndefined();
  });

  test("a duplicate does not dilute a real pair score", () => {
    const pair = slotOverlapScore(world, [id("a"), id("b")]);
    expect(pair).toBe(0);
    expect(slotOverlapScore(world, [id("a"), id("a"), id("b")])).toBe(pair);
  });
});
