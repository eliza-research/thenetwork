import { describe, expect, test } from "vitest";
import { organizingReach } from "../src/levers.ts";

describe("capital-organizing-reach-distinct-plans", () => {
  test("capital-organizing-reach-distinct-plans", () => {
    const mk = (id: string, planId: string) => ({ id, member: "m", category: "organizing", t: 1000, provenance: { planId } }); expect(organizingReach([mk("1", "p1"), mk("2", "p1"), mk("3", "p1")] as never, 2000).max).toBe(8);
    expect(organizingReach([mk("1", "p1"), mk("2", "p2"), mk("3", "p3")] as never, 2000).max).toBe(10);
  });
});
