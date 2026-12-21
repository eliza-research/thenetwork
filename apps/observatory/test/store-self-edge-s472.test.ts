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
});
