import { describe, expect, test } from "vitest";
import { composeGroup, poolCircles, poolGraph } from "../src/group.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { randomWorld } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("group forced member deduplication", () => {
  test("poolCircles and composeGroup deduplicate repeated forced member IDs", () => {
    const input = randomWorld({ seed: 1, members: 40, minors: false });
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed);
    const graph = poolGraph(w, "Friend", [...w.members.keys()]);
    const candidates = [...graph.profiles.keys()];
    expect(candidates.length).toBeGreaterThanOrEqual(4);

    const anchor = candidates.find(id => {
      const circles = poolCircles(graph, [id], 3, 4);
      return circles.length > 0;
    });
    expect(anchor).toBeDefined();

    const dedupedCircles = poolCircles(graph, [anchor!, anchor!], 3, 4);
    expect(dedupedCircles.length).toBeGreaterThan(0);
    for (const circle of dedupedCircles) {
      expect(new Set(circle.members).size).toBe(circle.members.length);
      expect(circle.members.filter(id => id === anchor)).toHaveLength(1);
    }

    const pool = [...graph.profiles.keys()].slice(0, 12).map(id => ({ id, affinity: 0.7 }));
    if (!pool.some(p => p.id === anchor)) pool.unshift({ id: anchor!, affinity: 0.7 });
    const composed = composeGroup(w, {
      pool,
      forced: [anchor!, anchor!],
      category: "social",
      minSize: 3,
      maxSize: 4,
      window: { start: input.now, end: input.now + 3_600_000 * 48 },
      needHost: false,
      alternates: 1,
    });
    if (composed) {
      expect(new Set(composed.primary).size).toBe(composed.primary.length);
      expect(composed.primary.filter(id => id === anchor)).toHaveLength(1);
    }
  });
});
