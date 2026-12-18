import { describe, expect, it } from "vitest";
import { DAY, type Facet, type Intent, type Member, type MemberId } from "@thenetwork/core";
import { cofounderIntentDetails, cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { runEngine } from "../src/engine.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import type { EngineInput } from "../src/types.ts";

const NOW = Date.UTC(2026, 10, 18, 16, 0, 0);

const baseMember = (id: MemberId, over: Partial<Member> = {}): Member => ({
  id,
  name: id,
  age: 29,
  joinedAt: NOW - 14 * DAY,
  state: "normal",
  homeCity: "nyc",
  unansweredProactive: 0,
  apps: ["ntwrk"],
  prefs: {
    categoriesOptIn: ["help", "social", "professional", "romance"],
    romanceOptIn: true,
    formats: ["one_to_one", "small_group"],
    quietHours: [22, 8],
    maxTravelMinutes: 45,
    onlyWhenAsked: false,
  },
  ...over,
});

const emptyInput = (over: Partial<EngineInput> = {}): EngineInput => ({
  now: NOW,
  members: [],
  facets: [],
  intents: [],
  presence: [],
  edges: [],
  recentProposals: [],
  events: [],
  ...over,
});

const mkCf = (id: MemberId, extraTags: string[]): { m: Member; f: Facet; i: Intent } => ({
  m: baseMember(id, { apps: ["career"] }),
  f: {
    id: `f-${id}`,
    memberId: id,
    app: "career",
    kind: "skill",
    value: "cofounder",
    tags: [
      "cofounder:commitment:full_time_now",
      "cofounder:stage:prototype",
      "cofounder:prefer:role",
      ...extraTags,
    ],
    scope: "matchable",
    provenance: "said",
    confidence: 1,
    confirmedByMember: true,
  },
  i: {
    id: `i-${id}`,
    memberId: id,
    app: "career",
    category: "professional",
    objective: cofounderIntentObjective,
    details: cofounderIntentDetails,
    status: "active",
    createdAt: NOW - DAY,
    horizonDays: 60,
  },
});

const proposalsFor = async (aEquity: string, bEquity: string): Promise<number> => {
  const a = mkCf("eq-a", [
    "cofounder:domain:climate",
    `cofounder:equity:${aEquity}`,
    "cofounder:role:technical",
  ]);
  const b = mkCf("eq-b", [
    "cofounder:domain:climate",
    `cofounder:equity:${bEquity}`,
    "cofounder:role:gtm",
  ]);
  const res = await runEngine(
    emptyInput({ members: [a.m, b.m], facets: [a.f, b.f], intents: [a.i, b.i] }),
    CAREER_ENGINE_CONFIG,
    { pack: careerPack },
  );
  return res.proposals.length;
};

describe("cofounder equity compatibility", () => {
  it("rejects equal vs minority_joiner in both orders", async () => {
    expect(await proposalsFor("equal", "minority_joiner")).toBe(0);
    expect(await proposalsFor("minority_joiner", "equal")).toBe(0);
  });

  it("keeps the other equity pairs unchanged", async () => {
    expect(await proposalsFor("equal", "equal")).toBe(1);
    expect(await proposalsFor("equal", "majority_lead")).toBe(0);
    expect(await proposalsFor("majority_lead", "minority_joiner")).toBe(1);
  });
});
