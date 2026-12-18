import { describe, expect, it } from "vitest";

import type { Edge } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { friendsPack } from "../src/packs/friendship/index.ts";
import { friendshipVectors } from "../src/packs/friendship/vectors.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

const edge = (from: string, to: string, type: Edge["type"]): Edge => ({
  from, to, type, strength: 1, explicit: true, createdAt: NOW,
});

// The Friend pack value of a/b in a world where both may share the neighbour u.
// a and b are identical in every world, so any difference is the two-hop
// shared-neighbour warmth bonus (one shared neighbour: round(25 * ln 2) = 17).
function pairValue(uAge: number, edges: Edge[]): number {
  const input = emptyInput(NOW);
  input.members.push(
    baseMember("a", { homeCity: "nyc", age: 30 }),
    baseMember("b", { homeCity: "nyc", age: 30 }),
    baseMember("u", { homeCity: "nyc", age: uAge }),
  );
  input.facets = ["a", "b", "u"].map(id => ({
    id: `${id}-verified`, memberId: id, kind: "trait" as const, value: "verified",
    tags: ["verify:liveness:pass", "verify:age:pass"],
    scope: "agent_private" as const, provenance: "said" as const, confidence: 1,
  }));
  input.presence = ["a", "b", "u"].map(id => ({
    memberId: id, city: "nyc" as const, type: "home" as const, areas: ["Greenpoint"],
  }));
  input.edges = edges;
  const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendsPack);
  const pa = w.match.profileIn("a", "Friend");
  const pb = w.match.profileIn("b", "Friend");
  if (!pa || !pb) throw new Error("expected Friend profiles for a and b");
  return friendshipVectors.packValue!(w, pa, pb);
}

const knowsBoth = [edge("a", "u", "knows"), edge("b", "u", "knows")];

// World keeps minors out of the warm graph entirely (a minor is never a
// two-hop intermediary) and lets blocks dominate (a blocked pair is never a
// warm tie). The Friend two-hop bonus must read that graph, not raw edges.
describe("friendship two-hop warmth bonus", () => {
  it("credits one shared adult neighbour", () => {
    expect(pairValue(30, knowsBoth)).toBe(pairValue(30, []) + 17);
  });

  it("does not route warmth through a minor neighbour", () => {
    expect(pairValue(16, knowsBoth)).toBe(pairValue(16, []));
  });

  it("does not credit a neighbour one side has blocked", () => {
    const blocked = [...knowsBoth, edge("a", "u", "blocked")];
    expect(pairValue(30, blocked)).toBe(pairValue(30, []));
  });

  it("does not credit a neighbour one side avoids", () => {
    const avoided = [...knowsBoth, edge("b", "u", "avoid")];
    expect(pairValue(30, avoided)).toBe(pairValue(30, []));
  });
});
