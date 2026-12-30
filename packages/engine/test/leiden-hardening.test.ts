import { describe, expect, test } from "vitest";
import {
  buildAdultCsrGraph,
  computeAdamicAdar,
  updateLeidenLocalDynamic,
  type AdultGraphMemberInput,
  type LeidenPartition,
} from "../src/leiden.ts";

describe("leiden hardening", () => {
  test("updateLeidenLocalDynamic remaps sparse/out-of-range community IDs without colliding new members or corrupting modularity", () => {
    const members: AdultGraphMemberInput[] = [
      { id: "a", age: 30, city: "nyc", desireTags: [] },
      { id: "b", age: 30, city: "la", desireTags: [] },
      { id: "c", age: 30, city: "sf", desireTags: [] },
    ];
    const positive = new Map<string, Map<string, number>>([
      ["a", new Map([["b", 0.5], ["c", 0.5]])],
      ["b", new Map([["a", 0.5]])],
      ["c", new Map([["a", 0.5]])],
    ]);
    const g = buildAdultCsrGraph(members, positive, new Set(), new Set());

    // Sparse community ID 2 equals prev.communityCount + 1 (1 + 1 = 2); negative/non-integer IDs must also be handled safely
    const prev: LeidenPartition = {
      gamma: 1,
      modularity: 0,
      communityOf: new Map([
        ["a", 2],
        ["b", -5],
      ]),
      membersOf: new Map([[2, ["a"]]]),
      communityCount: 1,
    };

    const next = updateLeidenLocalDynamic(prev, g, []);
    expect(Number.isFinite(next.modularity)).toBe(true);
    // "c" is isolated and new; it must not collide into "a"'s community
    expect(next.communityOf.get("c")).not.toBe(next.communityOf.get("a"));
    expect(next.communityOf.get("b")).not.toBe(next.communityOf.get("a"));
    expect(next.communityCount).toBe(3);

    // Huge sparse ID must not trigger massive Float64Array allocation
    const hugePrev: LeidenPartition = {
      gamma: 1,
      modularity: 0,
      communityOf: new Map([["a", 2_000_000_000]]),
      membersOf: new Map([[2_000_000_000, ["a"]]]),
      communityCount: 1,
    };
    const nextHuge = updateLeidenLocalDynamic(hugePrev, g, ["a"]);
    expect(Number.isFinite(nextHuge.modularity)).toBe(true);
    expect(nextHuge.communityOf.size).toBe(3);
  });

  test("buildAdultCsrGraph deduplicates member records and fails closed if any duplicate marks a member ineligible", () => {
    const members: AdultGraphMemberInput[] = [
      { id: "alice", age: 30, city: "nyc", desireTags: ["hiking"] },
      { id: "alice", age: 30, city: "nyc", desireTags: ["cooking"] },
      { id: "bob", age: 30, city: "nyc", desireTags: ["hiking"] },
      { id: "carol", age: 30, city: "nyc", desireTags: ["hiking"] },
      { id: "carol", age: 16, city: "nyc", desireTags: ["hiking"] },
    ];
    const g = buildAdultCsrGraph(members, new Map(), new Set(), new Set());
    expect(g.ids).toEqual(["alice", "bob"]);
    expect(g.idToIdx.size).toBe(2);
    expect(g.idToIdx.has("carol")).toBe(false);
  });

  test("computeAdamicAdar excludes blocked intermediate hops (a-x and x-b)", () => {
    const positive = new Map<string, Map<string, number>>([
      ["alice", new Map([["carol", 0.9]])],
      ["carol", new Map([["alice", 0.9], ["bob", 0.8]])],
      ["bob", new Map([["carol", 0.8]])],
    ]);
    const ids = ["alice", "bob", "carol"];
    const none = new Set<string>();

    // alice blocked intermediary carol -> must not traverse alice-carol-bob
    const blockedFirstHop = computeAdamicAdar(ids, positive, none, none, none, new Set(["alice|carol"]));
    expect(blockedFirstHop.get("alice")?.has("bob") ?? false).toBe(false);

    // carol blocked target bob -> must not traverse alice-carol-bob
    const blockedSecondHop = computeAdamicAdar(ids, positive, none, none, none, new Set(["bob|carol"]));
    expect(blockedSecondHop.get("alice")?.has("bob") ?? false).toBe(false);
  });
});
