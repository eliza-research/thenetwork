import { DAY, fromLocal } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { computeComponents } from "../src/scoring.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");

// Repetition added by the 14-day theme decay alone, for a candidate anchored on
// `label` after a recent proposal with `prevObjective` (fresh objective, so the
// shared-token path cannot fire).
function decay(prevObjective: string, label: string): number {
  const input = emptyInput(NOW);
  input.members.push(baseMember("u1", { homeCity: "nyc" }), baseMember("u2", { homeCity: "nyc" }), baseMember("u3", { homeCity: "nyc" }));
  input.recentProposals.push({
    id: "prev", kind: "intro", participants: ["u1", "u3"], alternates: [],
    objective: prevObjective, category: "hobby", city: "nyc", score: 0.6,
    components: { fit: 0.6, mutualBenefit: 0.6, warmPath: 0, novelty: 0.8, timingFit: 0.8, activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8 },
    exploration: false, explanations: {}, generator: "intent_to_capability", createdAt: NOW - 3 * DAY,
  });
  const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
  const cand: Candidate = {
    key: "cand", kind: "intro", generator: "intent_to_capability", category: "social",
    participants: ["u1", "u2"], roles: { u1: "peer", u2: "peer" }, format: "one_to_one",
    objective: "Gallery visit together", anchor: { type: "interest", id: `nyc:${label}`, label },
    city: "nyc", channels: new Set(["match"]), evidence: {}, fit: 0.6,
    benefit: { u1: 0.6, u2: 0.6 }, warm: 0, alternates: [], exploration: false,
    safetyClass: "low", timeSensitive: false, riskText: "",
  };
  const fresh: Candidate = { ...cand, objective: "Chess in the park", anchor: undefined };
  return computeComponents(w, cand).repetition - computeComponents(w, fresh).repetition;
}

describe("theme repetition anchor matching", () => {
  test("an anchor inside a longer word is not the same theme", () => {
    // "art" is a substring of "start"/"party", but neither proposal was about art.
    expect(decay("Start a book club", "art")).toBeLessThan(0.01);
    expect(decay("Party planning crew", "art")).toBeLessThan(0.01);
    expect(decay("Brunch crew", "run")).toBeLessThan(0.01);
  });

  test("a whole-word or phrase anchor still counts as the same theme", () => {
    expect(decay("Coffee chat around art", "art")).toBeGreaterThanOrEqual(0.08);
    expect(decay("Start a book club", "book club")).toBeGreaterThanOrEqual(0.08);
  });
});
