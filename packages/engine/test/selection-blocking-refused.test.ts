// A greedy refusal bars the refused member from every later reservation in the run
// (spec/selectionRun.md), whatever limits a later choice carries. The blocking-pair
// diagnostic must not count such a barred choice as blocking: x fills the contribution
// budget as host, is refused as host again, and the later guest choice (which needs no
// contribution slot) is skipped by the refusal rule, not left as a blocking pair.
import { expect, test } from "vitest";
import { DAY, EngineRng } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { blockingPairs, selectProposals } from "../src/policy.ts";
import type { Scored } from "../src/scoring.ts";
import type { Candidate, EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 9, 12, 12);

function world(refusedId = "x"): World {
  const ids = [refusedId, "a", "b", "c", "z"];
  const input: EngineInput = {
    now: NOW,
    members: ids.map(id => ({
      id, name: id, age: 30, homeCity: "nyc" as const, state: "open" as const, joinedAt: NOW - 90 * DAY,
      unansweredProactive: 0,
      prefs: { categoriesOptIn: ["social", "help"], quietHours: [22, 8] as [number, number], romanceOptIn: false, formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false },
    })),
    facets: [], intents: [], edges: [], interactions: [],
    presence: ids.map(id => ({ memberId: id, city: "nyc" as const, type: "home" as const, areas: ["manhattan"] })),
    // refused member already contributed once in the contribution window (limit 2).
    recentProposals: [{
      id: "past1", kind: "help", participants: [refusedId, "z"], alternates: [], objective: "help",
      city: "nyc", score: 0.5, components: {}, exploration: false, explanations: {},
      generator: "g", createdAt: NOW - DAY, category: "help", roles: { [refusedId]: "host", z: "guest" },
    }],
  };
  const cfg = resolveConfig({ exploration: { rate: 0, maxShare: 0 }, selection: { exposureFloorShare: 0 } });
  return new World(input, cfg, localEmbed, networkPack);
}

function cand(key: string, participants: string[], roles: Candidate["roles"], score: number): Scored {
  const c: Candidate = {
    key, kind: "intro", generator: "g", category: "social", participants, roles,
    format: "one_to_one", objective: key, city: "nyc", channels: new Set(["t"]),
    evidence: {}, fit: score, benefit: {}, warm: 0, alternates: [], exploration: false,
    safetyClass: "low", timeSensitive: false, riskText: key,
  };
  return {
    c,
    components: { fit: score, mutualBenefit: score, warmPath: 0, novelty: 1, timingFit: 1, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1 },
    score, threshold: 0.2, eligible: true,
  } as Scored;
}

test.each(["x", "constructor", "toString"])("a choice barred by a greedy refusal is not a blocking pair for %s", refusedId => {
  const w = world(refusedId);
  const scored = [
    cand("k1-host-a", [refusedId, "a"], { [refusedId]: "host", a: "guest" }, 0.9),
    cand("k2-host-b", [refusedId, "b"], { [refusedId]: "host", b: "guest" }, 0.8),
    cand("k3-guest-c", [refusedId, "c"], { [refusedId]: "guest", c: "peer" }, 0.7),
  ];
  const sel = selectProposals(w, scored, new EngineRng(1), {});
  expect(sel.selected.map(s => s.s.c.key)).toEqual(["k1-host-a"]);
  expect(sel.refusedMembers).toEqual([refusedId]);
  expect(Object.hasOwn(sel.refusedValues ?? {}, refusedId)).toBe(true);
  expect(blockingPairs(w, sel.selected, scored, { refused: new Map(Object.entries(sel.refusedValues ?? {})) })).toBe(0);
});
