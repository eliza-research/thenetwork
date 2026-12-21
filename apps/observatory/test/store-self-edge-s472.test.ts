import { describe, expect, test } from "vitest";
import { Store } from "../src/store.ts";

const store = () => new Store({} as never, { now: 0 } as never);

describe("store edges", () => {
  test("an edge between two members is added once", () => {
    const s = store();
    expect(s.addEdge({ type: "knows", from: "m1" as never, to: "m2" as never, strength: 1, createdAt: 0, origin: "sim" } as never)).toBe(true);
    expect(s.edges.size).toBe(1);
  });
  test("a self-loop is not a connection", () => {
    const s = store();
    expect(s.addEdge({ type: "knows", from: "m1" as never, to: "m1" as never, strength: 1, createdAt: 0, origin: "sim" } as never)).toBe(false);
    expect(s.edges.size).toBe(0);
    expect(s.stats().edgesByType).toEqual({});
  });
  test("a database snapshot counts only the edge between distinct members", () => {
    const s = store();
    const self = { id: "knows:m1|m1", type: "knows", from: "m1", to: "m1", strength: 1, createdAt: 0, origin: "graph" } as const;
    const pair = { ...self, id: "knows:m1|m2", to: "m2" } as const;
    s.replaceEdges(new Map([[self.id, self], [pair.id, pair]]) as never);
    expect(s.stats().edgesByType).toEqual({ knows: 1 });
  });
});
