import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { explain } from "../src/explain.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";
describe("explain duplicate participants", () => {
  test("a duplicated participant is explained and counted once", () => {
    const input = emptyInput();
    for (const id of ["a", "b", "c", "d", "e"]) {
      input.members.push(baseMember(id, { homeCity: "nyc", state: "normal" }));
      input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["west village"] });
      input.facets.push(facet(id, 0, "interest", "coffee and climbing", ["coffee", "climbing"]));
    }
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const candidate = {
      key: "cand:a:b", kind: "intro", category: "social", lane: "Friend", format: "one_to_one",
      generator: "interest_cluster", participants: ["a", "b", "b", "c", "d", "e"], alternates: [],
      roles: {}, objective: "Meet over coffee", channels: new Set(["interest"]),
      evidence: {}, benefit: {}, fit: 0.8, warm: 0, exploration: false,
      timeSensitive: false, safetyClass: "low", riskText: "",
    } as unknown as Candidate;
    const out = explain(w, candidate);
    expect(Object.keys(out.explanations).sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(out.explanations.a).toContain("Plus 1 more.");
    expect(out.explanations.a).not.toContain("Plus 2 more.");
  });
});
