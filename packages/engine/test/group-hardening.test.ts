import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { composeGroup, poolCircles, poolGraph } from "../src/group.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

function buildFriendWorld(ids: readonly string[]) {
  const now = Date.UTC(2026, 10, 16, 12);
  const input = emptyInput(now);
  for (const id of ids) {
    input.members.push(baseMember(id, { state: "open" }));
    input.facets.push({
      id: `f-${id}`,
      memberId: id,
      kind: "interest",
      value: "coffee and hiking",
      tags: ["coffee", "hiking"],
      scope: "shareable",
      confidence: 1,
      provenance: "said",
    });
    input.intents.push({
      id: `i-${id}`,
      memberId: id,
      category: "social",
      objective: "Meet friends for coffee",
      status: "active",
      createdAt: now - 1000,
      horizonDays: 30,
    });
  }
  const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
  return { w, now };
}

describe("group poolGraph, poolCircles, and composeGroup finite-bound and prototype-key hardening", () => {
  test("poolGraph filters non-finite custom pair scores before sorting so edge ordering stays deterministic", () => {
    const { w } = buildFriendWorld(["a", "b", "c", "d"]);
    const scores: Record<string, number> = {
      "a:b": 300,
      "a:c": Number.NaN,
      "a:d": 900,
      "b:c": Number.POSITIVE_INFINITY,
      "b:d": 600,
      "c:d": 800,
    };
    const g = poolGraph(w, "Friend", ["a", "b", "c", "d"], (x, y) => {
      const k = x.memberId < y.memberId ? `${x.memberId}:${y.memberId}` : `${y.memberId}:${x.memberId}`;
      return scores[k];
    });
    expect(g.edges.map(e => e.value)).toEqual([900, 800, 600, 300]);
  });

  test("poolCircles returns empty cleanly when minimum > maximum or bounds are NaN", () => {
    const { w } = buildFriendWorld(["a", "b", "c"]);
    const g = poolGraph(w, "Friend", ["a", "b", "c"], () => 800);
    expect(poolCircles(g, [], 4, 2)).toEqual([]);
    expect(poolCircles(g, [], Number.NaN, Number.NaN)).toEqual([]);
  });

  test("composeGroup handles NaN alternates cleanly (0 alternates, no RangeError) and defines __proto__ own role", () => {
    const { w, now } = buildFriendWorld(["__proto__", "m2", "m3", "m4"]);
    const res = composeGroup(w, {
      pool: [
        { id: "__proto__", affinity: 0.9 },
        { id: "m2", affinity: 0.9 },
        { id: "m3", affinity: 0.8 },
        { id: "m4", affinity: 0.8 },
      ],
      category: "social",
      minSize: 2,
      maxSize: 3,
      window: { start: now, end: now + 7 * 86400_000 },
      needHost: false,
      alternates: Number.NaN,
    });
    expect(res).not.toBeNull();
    expect(res!.alternates).toEqual([]);
    if (res!.primary.includes("__proto__")) {
      expect(Object.hasOwn(res!.roles, "__proto__")).toBe(true);
    }
  });
});
