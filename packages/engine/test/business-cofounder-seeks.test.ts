// spec/cofounderIntent.md, "Story: Meet a cofounder as an equal": the shell
// lists a wanted value as a seek. A both member wants any stated role; an
// either member wants any stated idea and any stated risk profile; a
// bootstrapped member wants bootstrapped or either, and a venture-scale member
// wants venture scale or either. The career Cofounder lane builds its seeks
// in packs/career/cofounder.ts and must list the same wanted values as the
// network copy (packs/network/cofounderFacts.ts).
import { describe, expect, it } from "vitest";
import { DAY, type Facet, type Intent, type Member, type MemberId } from "@thenetwork/core";
import { cofounderIntentDetails, cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { careerCofounderTags } from "../src/packs/career/cofounder.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 18, 16, 0, 0);

const member = (id: MemberId): Member => ({
  id, name: id, age: 29, joinedAt: NOW - 14 * DAY, state: "normal", homeCity: "nyc", unansweredProactive: 0, apps: ["career"],
  prefs: { categoriesOptIn: ["professional"], romanceOptIn: false, formats: ["one_to_one"], quietHours: [22, 8], maxTravelMinutes: 45, onlyWhenAsked: false },
});
const facet = (id: MemberId, tags: string[]): Facet => ({
  id: `f-${id}`, memberId: id, app: "career", kind: "skill", value: "cofounder", tags,
  scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true,
});
const intent = (id: MemberId): Intent => ({
  id: `i-${id}`, memberId: id, app: "career", category: "professional", objective: cofounderIntentObjective,
  details: cofounderIntentDetails, status: "active", createdAt: NOW - DAY, horizonDays: 60,
});

function seeksOf(tags: string[]): string[] {
  const input: EngineInput = {
    now: NOW, members: [member("a")], facets: [facet("a", tags)], intents: [intent("a")],
    presence: [], edges: [], recentProposals: [], events: [],
  };
  const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
  return careerCofounderTags(w, "a").seeks.filter(t => t.startsWith("cofounder_"));
}

describe("career cofounder seeks list every wanted value", () => {
  it("a both member with a rated role seeks every stated role", () => {
    expect(seeksOf(["cofounder:role:both", "cofounder:prefer:role"])).toEqual([
      "cofounder_role:technical", "cofounder_role:business", "cofounder_role:product_design", "cofounder_role:gtm_ops",
    ]);
  });

  it("an either-idea member with a rated idea seeks both stated idea values", () => {
    expect(seeksOf(["cofounder:idea:either", "cofounder:prefer:idea"])).toEqual([
      "cofounder_idea:has_idea", "cofounder_idea:open",
    ]);
  });

  it("a rated risk profile seeks every wanted risk value, including either", () => {
    expect(seeksOf(["cofounder:risk:bootstrapped", "cofounder:prefer:risk"])).toEqual([
      "cofounder_risk:bootstrapped", "cofounder_risk:either",
    ]);
    expect(seeksOf(["cofounder:risk:venture_scale", "cofounder:prefer:risk"])).toEqual([
      "cofounder_risk:venture_scale", "cofounder_risk:either",
    ]);
    expect(seeksOf(["cofounder:risk:either", "cofounder:must:risk"])).toEqual([
      "cofounder_risk:bootstrapped", "cofounder_risk:venture_scale", "cofounder_risk:either",
    ]);
  });

  it("an unrated fact adds no seek", () => {
    expect(seeksOf(["cofounder:role:both", "cofounder:idea:either", "cofounder:risk:either"])).toEqual([]);
  });
});
