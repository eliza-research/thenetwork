import { describe, expect, test } from "vitest";
import { poolCircles } from "../src/group.ts";

const profile = (id: string) => ({
  id, memberId: id, capacity: 1, standing: 0, uncertainty: 0, ordinal: 0,
});
const ids = ["a", "b", "c"];
const graph = {
  lane: "Friend",
  profiles: new Map(ids.map(id => [id, profile(id)])),
  edges: ids.flatMap((a, i) => ids.slice(i + 1).map(b => ({ a, b, key: `${a}|${b}`, value: 500 }))),
  edgesByEntity: new Map(ids.map(id => [id, []])),
  pairs: [],
  value: (a: string, b: string) => (a === b ? undefined : 500),
  incumbents: [],
} as never;

describe("poolCircles forced members", () => {
  test("a forced member listed twice is seated once", () => {
    const circles = poolCircles(graph, ["a", "a"] as never, 3, 6);
    expect(circles.length).toBeGreaterThan(0);
    for (const circle of circles) {
      expect(new Set(circle.members).size).toBe(circle.members.length);
      expect(circle.members).toContain("a");
    }
  });

  test("distinct forced members are seated as before", () => {
    const circles = poolCircles(graph, ["a", "b"] as never, 3, 6);
    expect(circles.length).toBeGreaterThan(0);
    for (const circle of circles) {
      expect(circle.members).toContain("a");
      expect(circle.members).toContain("b");
    }
  });
});
