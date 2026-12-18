import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph, type AdultGraphMemberInput, type CsrAdultGraph } from "../src/leiden.ts";
import { computeAdamicAdar } from "../src/leiden.ts";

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

describe("computeAdamicAdar hub fanout cap", () => {
  test("already-direct neighbours do not consume the hub fanout cap", () => {
    // carol is a hub: 128 of her neighbours are already alice's direct
    // neighbours (ineligible 2-hop targets) and outrank bob, the only
    // eligible target. The cap must bound scored targets, not scanned
    // entries, so bob still receives his exact Adamic-Adar score.
    const hubs = Array.from({ length: 128 }, (_, i) => `h${i}`);
    const aliceNbrs = new Map<string, number>([["carol", 0.9]]);
    const carolNbrs = new Map<string, number>([["alice", 0.9], ["bob", 0.8]]);
    for (const h of hubs) {
      aliceNbrs.set(h, 0.5);
      carolNbrs.set(h, 0.99);
    }
    const graph = new Map<string, Map<string, number>>([
      ["alice", aliceNbrs],
      ["carol", carolNbrs],
      ["bob", new Map([["carol", 0.8]])],
    ]);
    const out = computeAdamicAdar(["alice", "bob", "carol"], graph, none, none, none, none);
    // sx * sb / ln(1 + deg(carol)); deg(carol) = 128 hubs + alice + bob.
    expect(out.get("alice")?.get("bob")).toBeCloseTo((0.9 * 0.8) / Math.log(131), 9);
    expect(out.get("alice")?.size).toBe(1);
  });
});
