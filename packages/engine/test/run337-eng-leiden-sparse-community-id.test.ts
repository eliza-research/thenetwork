import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph, updateLeidenLocalDynamic } from "../src/leiden.ts";

describe("eng-leiden-sparse-community-id", () => {
  test("eng-leiden-sparse-community-id", () => {
    const members = ["a", "b", "c", "d"].map(id => ({ id, age: 30, city: "nyc", desireTags: [] })) as never[];
    const graph = buildAdultCsrGraph(members, new Map([["a", new Map([["b", 0.9]])], ["b", new Map([["d", 0.9]])]]) as never, new Set(), new Set());
    const prev = { gamma: 1, modularity: 0, communityOf: new Map([["a", 0], ["b", 3], ["c", 0]]), membersOf: new Map(), communityCount: 2 } as never;
    const out = updateLeidenLocalDynamic(prev, graph, []);
    expect(out.communityOf.get("d" as never)).not.toBe(out.communityOf.get("b" as never));
    const prevNaN = { gamma: 1, modularity: 0, communityOf: new Map([["a", 0], ["b", NaN], ["c", 0]]), membersOf: new Map(), communityCount: 2 } as never; const outNaN = updateLeidenLocalDynamic(prevNaN, graph, []); expect(outNaN.communityOf.get("d" as never)).not.toBe(outNaN.communityOf.get("a" as never)); const prevInf = { gamma: 1, modularity: 0, communityOf: new Map([["a", 0], ["b", Infinity], ["c", 0]]), membersOf: new Map(), communityCount: 2 } as never; expect(updateLeidenLocalDynamic(prevInf, graph, []).communityOf.get("d" as never)).not.toBe(0);
  });
});
