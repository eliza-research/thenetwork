import { describe, expect, test } from "vitest";
import { poolCircles } from "../src/group.ts";

const ids = ["a", "b", "c", "d"] as const;
const profiles = new Map(ids.map((id, ordinal) => [id, {
  id, memberId: id, capacity: 1, standing: 50, ordinal, uncertainty: 1,
}]));
const edges = ids.flatMap((a, i) => ids.slice(i + 1).map(b => ({ a, b, key: `${a}|${b}`, value: 900 })));
const graph = {
  lane: "Friend",
  profiles,
  edges,
  edgesByEntity: new Map(ids.map(id => [id, edges.filter(e => e.a === id || e.b === id)])),
  pairs: edges.map(({ a, b, value }) => ({ a, b, value })),
  value: (a: string, b: string) => a === b ? undefined : 900,
  incumbents: [],
};

describe("poolCircles forced members", () => {
  test("a repeated forced member is seated once", () => {
    const repeated = poolCircles(graph as never, ["a", "a", "b"] as never, 3, 4);
    const once = poolCircles(graph as never, ["a", "b"] as never, 3, 4);
    expect(repeated).toEqual(once);
    expect(repeated.length).toBeGreaterThan(0);
    for (const circle of repeated) {
      expect(new Set(circle.members).size).toBe(circle.members.length);
      expect(circle.evidence.size).toBe(circle.members.length);
    }
  });

  test("single and empty forced lists keep their circles", () => {
    expect(poolCircles(graph as never, ["a"] as never, 3, 4).length).toBeGreaterThan(0);
    expect(poolCircles(graph as never, [] as never, 3, 4).length).toBeGreaterThan(0);
    expect(poolCircles(graph as never, ["missing", "missing"] as never, 3, 4)).toEqual([]);
  });
});
