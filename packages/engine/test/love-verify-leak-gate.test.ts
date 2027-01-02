import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import * as A from "../src/attention.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { privateVocabulary } from "../src/explain.ts";
import { checkMemberFacing } from "../src/judgeCommon.ts";
import { LOVE_ENGINE_CONFIG, lovePack } from "../src/packs/love/index.ts";
import { World } from "../src/world.ts";
import type { EngineInput } from "../src/types.ts";

describe("lovePack member-facing leak gate with verification facets", () => {
  const now = Date.UTC(2026, 9, 5, 16);
  const input: EngineInput = {
    now,
    members: [
      {
        id: "alex",
        name: "Alex Rivera",
        age: 30,
        homeCity: "nyc",
        state: "normal",
        joinedAt: now - 30 * DAY,
        unansweredProactive: 0,
        prefs: { categoriesOptIn: ["romance"], romanceOptIn: true, formats: ["one_to_one"], maxTravelMinutes: 60, onlyWhenAsked: false, quietHours: [22, 8] },
      },
      {
        id: "blair",
        name: "Blair Chen",
        age: 29,
        homeCity: "nyc",
        state: "normal",
        joinedAt: now - 30 * DAY,
        unansweredProactive: 0,
        prefs: { categoriesOptIn: ["romance"], romanceOptIn: true, formats: ["one_to_one"], maxTravelMinutes: 60, onlyWhenAsked: false, quietHours: [22, 8] },
      },
    ],
    facets: [
      // Production staff verification facet shape (packages/network/service/service.ts):
      // "${check} check passed" with agent_private scope.
      { id: "blair:verify:age", memberId: "blair", kind: "fact", value: "age check passed", tags: ["verify:age:pass"], scope: "agent_private", provenance: "vouched", confidence: 0.95 },
      { id: "blair:verify:liveness", memberId: "blair", kind: "fact", value: "liveness check passed", tags: ["verify:liveness:pass"], scope: "agent_private", provenance: "vouched", confidence: 0.95 },
      { id: "blair:canary", memberId: "blair", kind: "fact", value: "private note CANARY-VERIFY-001 about therapy", tags: ["private_note"], scope: "agent_private", provenance: "said", confidence: 0.9 },
      { id: "blair:interest", memberId: "blair", kind: "interest", value: "museums", tags: ["museums"], scope: "shareable", provenance: "said", confidence: 1 },
      { id: "alex:interest", memberId: "alex", kind: "interest", value: "museums", tags: ["museums"], scope: "shareable", provenance: "said", confidence: 1 },
    ],
    intents: [],
    presence: [
      { memberId: "alex", city: "nyc", type: "home", areas: [] },
      { memberId: "blair", city: "nyc", type: "home", areas: [] },
    ],
    edges: [],
    recentProposals: [],
  };

  test("loveProbeText passes checkMemberFacing for verified members while private/canary/liveness tokens stay blocked", () => {
    const w = new World(input, resolveConfig({ ...LOVE_ENGINE_CONFIG, seed: 1 }), localEmbed, lovePack);
    const probe = A.buildProbe(w, { proposalId: "p1", kind: "intro", category: "romance", objective: "coffee date", tz: "America/New_York" }, "alex", ["blair"], now);
    expect(probe).not.toBeNull();
    expect(probe!.text).toContain("Want me to check if they're up for it?");

    const vocab = privateVocabulary(w, ["blair"]);
    expect(checkMemberFacing(probe!.text, vocab)).toEqual({ ok: true, reasons: [] });

    // Privacy invariants remain strictly enforced: canary, sensitive/private facts, and verification status tokens stay blocked.
    expect(checkMemberFacing("They mentioned CANARY-VERIFY-001.", vocab).ok).toBe(false);
    expect(checkMemberFacing("They go to therapy on Thursdays.", vocab).ok).toBe(false);
    expect(checkMemberFacing("Their liveness verification passed.", vocab).ok).toBe(false);
  });
});
