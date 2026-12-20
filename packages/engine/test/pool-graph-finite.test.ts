import { describe, expect, test } from "vitest";
import { poolGraph } from "../src/group.ts";

describe("poolGraph non-finite scores", () => {
  test("a NaN-scored pair is unknown, a finite pair is kept", () => {
    const w = {
      match: { profileIn: (id: string) => ({ id, memberId: id }) },
      feedback: [], interactions: [], now: 0,
    };
    const graph = poolGraph(w as never, "Friend" as never, ["a", "b", "c"] as never,
      (x: { id: string }, y: { id: string }) => (y.id === "b" || x.id === "b" ? Number.NaN : 500));
    expect(graph.value("a" as never, "b" as never)).toBeUndefined();
    expect(graph.value("a" as never, "c" as never)).toBe(500);
    expect(graph.edges.every(e => Number.isFinite(e.value))).toBe(true);
  });
});
