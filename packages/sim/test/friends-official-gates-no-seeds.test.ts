import { describe, expect, it } from "vitest";
import { officialGates } from "../src/apps/friends/gates.ts";

describe("friends official safety gates with no seeds", () => {
  it("do not pass on an empty pack seed list", () => {
    const safety = officialGates([], [], []).filter(g => ["minors", "known_adversary", "openness"].includes(g.id));
    expect(safety).toHaveLength(3);
    expect(safety.every(g => !g.pass)).toBe(true);
  });
});
