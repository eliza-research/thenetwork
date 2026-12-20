import { describe, expect, test } from "vitest";
import { Store } from "../src/store.ts";

const store = () => new Store({} as any, { now: 0 } as any);
const edge = (strength: number) => ({ from: "a" as any, to: "b" as any, type: "met" as any, strength, createdAt: 0, origin: "learned" as any });

describe("edge strength", () => {
  test("a non-finite strength adds no edge and does not replace a real one", () => {
    const s = store();
    expect(s.addEdge(edge(Number.NaN))).toBe(false);
    expect(s.edges.size).toBe(0);
    expect(s.addEdge(edge(0.5))).toBe(true);
    expect(s.addEdge(edge(Number.POSITIVE_INFINITY))).toBe(false);
    expect([...s.edges.values()][0]!.strength).toBe(0.5);
  });
  test("a stronger real edge still replaces the weaker one", () => {
    const s = store();
    s.addEdge(edge(0.5));
    expect(s.addEdge(edge(0.8))).toBe(false);
    expect([...s.edges.values()][0]!.strength).toBe(0.8);
  });
});
