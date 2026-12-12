import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph, computeAdamicAdar, computeBurtBrokerage, detectLeidenCommunities } from "../src/leiden.ts";

const none = new Set<string>();
describe("Leiden weights and gamma", () => {
  test("brokerage ignores non-finite and non-positive weights", () => {
    const clean = new Map([["alice", new Map([["bob", 1], ["carol", 1]])]]);
    const dirty = new Map([["alice", new Map([["bob", 1], ["carol", 1], ["dan", Number.NaN], ["erin", Infinity], ["fred", -5]])]]);
    expect(computeBurtBrokerage(["alice"], clean, none).get("alice")).toBe(0.5);
    expect(computeBurtBrokerage(["alice"], dirty, none).get("alice")).toBe(0.5);
  });

  test("Adamic-Adar emits no score from bad weights", () => {
    const ids = ["alice", "bob", "carol"];
    const nanSx = new Map([["alice", new Map([["carol", Number.NaN]])], ["carol", new Map([["alice", 0.9], ["bob", 0.8]])]]);
    expect(computeAdamicAdar(ids, nanSx, none, none, none, none).get("alice")).toBeUndefined();
    const negSb = new Map([["alice", new Map([["carol", 0.9]])], ["carol", new Map([["alice", 0.9], ["bob", -0.8]])]]);
    expect(computeAdamicAdar(ids, negSb, none, none, none, none).get("alice")).toBeUndefined();
  });

  test("gamma must be finite and non-negative", () => {
    const graph = buildAdultCsrGraph(
      [{ id: "a", age: 30, city: "nyc", desireTags: ["hiking"] }, { id: "b", age: 30, city: "nyc", desireTags: ["hiking"] }],
      new Map(), none, none,
    );
    expect(() => detectLeidenCommunities(graph, Number.NaN)).toThrow(RangeError);
    expect(() => detectLeidenCommunities(graph, -1)).toThrow(RangeError);
    expect(detectLeidenCommunities(graph, 0).gamma).toBe(0);
  });
});
