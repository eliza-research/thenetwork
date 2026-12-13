import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { screenCandidate } from "../src/filters.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";
describe("kept alternates deduplication", () => {
  test("duplicate alternates and a participant alternate are listed once or not at all", () => {
    const input = emptyInput();
    for (const id of ["a", "b", "alt-ok"]) {
      input.members.push(baseMember(id, { homeCity: "nyc", state: "normal" }));
      input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["west village"] });
      input.facets.push(facet(id, 0, "interest", "coffee and climbing", ["coffee", "climbing"]));
    }
    input.edges.push({ from: "a", to: "b", type: "knows", strength: 0.5, explicit: true, createdAt: input.now - 86_400_000 });
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const candidate = {
      key: "cand:a:b", kind: "intro", category: "social", lane: "Friend", format: "one_to_one",
      generator: "interest_cluster", participants: ["a", "b"], alternates: ["alt-ok", "alt-ok", "a"],
      roles: { a: "peer", b: "peer" }, objective: "Meet over coffee", channels: new Set(["interest"]),
      evidence: { a: [], b: [] }, benefit: { a: 0.8, b: 0.8 }, fit: 0.8, warm: 0,
      exploration: false, timeSensitive: false, safetyClass: "low", riskText: "",
    } as unknown as Candidate;
    expect(screenCandidate(w, candidate)).toEqual({ phase: "Passed", alternates: ["alt-ok"] });
  });
});
