import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph, type AdultGraphMemberInput, type CsrAdultGraph } from "../src/leiden.ts";
import { computeAdamicAdar, computeBurtBrokerage, detectLeidenCommunities, updateLeidenLocalDynamic } from "../src/leiden.ts";

const ringWeight = (n: number) => 0.22 / (1 + Math.log(1 + n));

const members = (n: number): AdultGraphMemberInput[] =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i}`, age: 30, city: "nyc", desireTags: ["hiking"] }));

const graph = (n: number) => buildAdultCsrGraph(members(n), new Map(), new Set(), new Set());

function edgeWeight(g: CsrAdultGraph, a: string, b: string): number | undefined {
  const u = g.idToIdx.get(a)!;
  const v = g.idToIdx.get(b)!;
  for (let p = g.rowPtr[u]!; p < g.rowPtr[u + 1]!; p++) if (g.colIdx[p] === v) return g.weights[p]!;
  return undefined;
}

function edgeCount(g: CsrAdultGraph): number {
  let directed = 0;
  for (let u = 0; u < g.ids.length; u++) directed += g.rowPtr[u + 1]! - g.rowPtr[u]!;
  return directed / 2;
}

describe("buildAdultCsrGraph city+tag ring", () => {
  test("six members sharing a city and tag form the complete ring (wrap edge included)", () => {
    const g = graph(6);
    const w = ringWeight(6);
    expect(edgeCount(g)).toBe(15);
    for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) {
      expect(edgeWeight(g, `m${i}`, `m${j}`)).toBeCloseTo(w, 5);
    }
    expect(g.totalEdgeWeight).toBeCloseTo(15 * w, 5);
  });

  test("seven members form the complete ring", () => {
    const g = graph(7);
    const w = ringWeight(7);
    expect(edgeCount(g)).toBe(21);
    for (let i = 0; i < 7; i++) for (let j = i + 1; j < 7; j++) {
      expect(edgeWeight(g, `m${i}`, `m${j}`)).toBeCloseTo(w, 5);
    }
    expect(g.totalEdgeWeight).toBeCloseTo(21 * w, 5);
  });

  test("ten members link to their four cyclic neighbours on each side, not the opposite member", () => {
    const g = graph(10);
    const w = ringWeight(10);
    expect(edgeCount(g)).toBe(40);
    for (let i = 0; i < 10; i++) for (let j = i + 1; j < 10; j++) {
      const cyclic = Math.min(j - i, 10 - (j - i));
      if (cyclic <= 4) expect(edgeWeight(g, `m${i}`, `m${j}`)).toBeCloseTo(w, 5);
      else expect(edgeWeight(g, `m${i}`, `m${j}`)).toBeUndefined();
    }
    expect(g.totalEdgeWeight).toBeCloseTo(40 * w, 5);
  });

  test("five members stay complete (small-group path)", () => {
    const g = graph(5);
    expect(edgeCount(g)).toBe(10);
    expect(g.totalEdgeWeight).toBeCloseTo(10 * ringWeight(5), 5);
  });
});

// alice — carol — bob chain. bob is only reachable as a 2-hop target of alice.
const positive = new Map([
  ["alice", new Map([["carol", 0.9]])],  
  ["carol", new Map([["alice", 0.9], ["bob", 0.8]])],  
  ["bob", new Map([["carol", 0.8]])],  
]);  
const ids = ["alice", "bob", "carol"];
const none = new Set<string>();

describe("computeAdamicAdar held/paused targets", () => {
  test("a held member is never recommended as a 2-hop target", () => { 
    const out = computeAdamicAdar(ids, positive, new Set(["bob"]), none, none, none);       
    expect(out.get("alice")?.has("bob") ?? false).toBe(false);       
  });       

  test("a paused member is never recommended as a 2-hop target", () => { 
    const out = computeAdamicAdar(ids, positive, none, new Set(["bob"]), none, none);       
    expect(out.get("alice")?.has("bob") ?? false).toBe(false);       
  });       

  test("control: with nobody held or paused the target keeps its exact score", () => { 
    const out = computeAdamicAdar(ids, positive, none, none, none, none);       
    // sx * sb * 1/log(1 + deg(carol)) = 0.9 * 0.8 / ln(3)       
    expect(out.get("alice")?.get("bob")).toBeCloseTo((0.9 * 0.8) / Math.log(3), 9);       
  });       

  test("control: a held intermediary still blocks the path (existing behaviour)", () => { 
    const out = computeAdamicAdar(ids, positive, new Set(["carol"]), none, none, none);       
    expect(out.get("alice")).toBeUndefined();       
  });       
});         


import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("non-finite warm edge strengths", () => {
  const solo = (id: string): AdultGraphMemberInput => ({ id, age: 30, city: `city-${id}`, desireTags: [`tag-${id}`] });

  test("buildAdultCsrGraph drops a NaN strength instead of storing a NaN weight", () => {
    const positive = new Map([
      ["a", new Map([["b", Number.NaN]])],
      ["b", new Map([["a", Number.NaN], ["c", 0.5]])],
      ["c", new Map([["b", 0.5]])],
    ]);
    const g = buildAdultCsrGraph([solo("a"), solo("b"), solo("c")], positive, new Set(), new Set());
    expect(edgeWeight(g, "a", "b")).toBeUndefined();
    expect(edgeWeight(g, "b", "c")).toBeCloseTo(0.5, 5);
    expect(Number.isFinite(g.totalEdgeWeight)).toBe(true);
    expect(g.totalEdgeWeight).toBeCloseTo(0.5, 5);
    for (const d of g.degrees) expect(Number.isFinite(d)).toBe(true);
    const partition = detectLeidenCommunities(g);
    expect(Number.isFinite(partition.modularity)).toBe(true);
  });

  test("a NaN-strength warm edge neither creates nor overwrites a warm tie in World", () => {
    const input = emptyInput();
    input.members = [baseMember("a"), baseMember("b"), baseMember("c"), baseMember("d")];
    const edge = (from: string, to: string, strength: number) => ({
      from, to, type: "knows" as const, strength, explicit: true, createdAt: input.now,
    });
    input.edges = [edge("a", "b", 0.8), edge("a", "b", Number.NaN), edge("c", "d", Number.NaN)];
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed);
    expect(w.positive.get("a")?.get("b")).toBe(0.8);
    expect(w.isWarm("a", "b")).toBe(true);
    expect(w.positive.get("c")?.has("d") ?? false).toBe(false);
    expect(w.isWarm("c", "d")).toBe(false);
    expect(Number.isFinite(w.adultGraph.totalEdgeWeight)).toBe(true);
  });
});
describe("non-positive and non-finite strengths", () => {
  const two = [
    { id: "a", age: 30, city: "nyc", desireTags: ["hiking"] },
    { id: "b", age: 30, city: "la", desireTags: ["surfing"] },
  ];
  test("a negative or NaN strength creates no edge; a positive one still does", () => {
    for (const s of [0, -5, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      const g = buildAdultCsrGraph(two, new Map([["a", new Map([["b", s]])]]), new Set(), new Set());
      expect(edgeWeight(g, "a", "b")).toBeUndefined();
      expect(g.totalEdgeWeight).toBe(0);
    }
    const ok = buildAdultCsrGraph(two, new Map([["a", new Map([["b", 0.5]])]]), new Set(), new Set());
    expect(edgeWeight(ok, "a", "b")).toBeCloseTo(0.5, 5);
  });
  test("a NaN brokerage weight does not poison the score", () => {
    const pos = new Map([["alice", new Map([["carol", Number.NaN], ["bob", 1], ["dave", 1]])]]);
    const out = computeBurtBrokerage(["alice"], pos, new Set());
    expect(Number.isFinite(out.get("alice"))).toBe(true);
  });
  test("NaN and negative Adamic-Adar legs produce no score", () => {
    const nanLeg = new Map([["alice", new Map([["carol", Number.NaN]])], ["carol", new Map([["alice", 0.9], ["bob", 0.8]])]]);
    expect(computeAdamicAdar(ids, nanLeg, none, none, none, none).get("alice")).toBeUndefined();
    const negLeg = new Map([["alice", new Map([["carol", 0.9]])], ["carol", new Map([["alice", 0.9], ["bob", -0.8]])]]);
    expect(computeAdamicAdar(ids, negLeg, none, none, none, none).get("alice")?.has("bob") ?? false).toBe(false);
  });
});

test("full and incremental runs require finite, nonnegative gamma", () => {
  const g = graph(2);
  const valid = detectLeidenCommunities(g, 0);
  expect(updateLeidenLocalDynamic(valid, g, ["m0"]).gamma).toBe(0);
  for (const gamma of [Number.NaN, -1, Infinity]) {
    expect(() => detectLeidenCommunities(g, gamma)).toThrow(RangeError);
    expect(() => updateLeidenLocalDynamic({ ...valid, gamma }, g, ["m0"])).toThrow(RangeError);
  }
});

test("self edges, invalid weights and minors do not affect adult brokerage or two-hop scores", () => {
  const minors = new Set(["teen"]);
  const clean = new Map([
    ["alice", new Map([["bob", 1], ["carol", 1]])],
    ["bob", new Map([["alice", 1], ["carol", 1], ["dana", 1]])],
  ]);
  const dirty = new Map(clean);
  dirty.set("alice", new Map([["bob", 1], ["carol", 1], ["alice", 5], ["teen", 2], ["dana", Number.NaN]]));
  dirty.set("bob", new Map([["alice", 1], ["carol", 1], ["dana", 1], ["bob", 5], ["teen", 2], ["eve", -1]]));
  const ids = ["alice", "teen"];
  const none = new Set<string>();
  const brokerage = computeBurtBrokerage(ids, clean, minors);
  const scores = computeAdamicAdar(ids, clean, none, none, minors, none);
  expect(scores.get("alice")?.get("dana")).toBeGreaterThan(0);
  expect(computeBurtBrokerage(ids, dirty, minors)).toEqual(brokerage);
  expect(computeAdamicAdar(ids, dirty, none, none, minors, none)).toEqual(scores);
});
