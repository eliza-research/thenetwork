import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import {
  canShareDesireData,
  DESIRE_LANE_REGISTRY,
  getDesireLane,
  registerDesireLane,
  requireDesireLane,
  type DesireLaneSpec,
} from "../src/desire-lanes.ts";
import type { BrandAppId } from "../src/types.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

const ADMIN_TOKEN = "tok-admin-desire-airgap-test";
const HASH_KEY = "desire-airgap-hash-key-0123456789ab";

async function makeStore(
  prefix: string,
  clock: SimClock,
  hashKey: string,
): Promise<MarketingStore> {
  if (pgAvailable) {
    const dbUrl = await migratedDb(prefix);
    onTestFinished(() => dropDb(dbUrl));
    const pgStore = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => pgStore.close());
    return pgStore;
  }
  return new MemoryMarketingStore({ clock, hashKey });
}

function makeCustomLane(overrides: Partial<DesireLaneSpec> & { id: string }): DesireLaneSpec {
  return {
    label: "Custom Test Lane",
    humanPromise: "Curated local gatherings.",
    launchStatus: "experimental",
    defaultAppId: "friends",
    compatibleAppIds: ["friends"],
    airGapGroup: "social_general",
    minMemberAge: 18,
    minPaidMarketingAge: 18,
    teenEligible: false,
    outcomeMetric: "friend_hangout_attended",
    t3OutcomeWeight: 2.0,
    pitchHook: "Show up for a vetted local table.",
    discoveryKeywords: [`zxq_kw_${overrides.id.replace(/[^a-z0-9]/gi, "_")}`],
    preferredAgentPersonas: ["venn"],
    ...overrides,
  };
}

describe('spec/marketingPolicy.md, "Brand isolation keeps slop.date and peon.biz strictly air-gapped" and teen-safety invariants in desire-lanes', () => {
  test("POST /api/discovery and POST /api/agents/:id/tick CLASSIFY_LANE strip air-gapped slop.date <-> peon.biz secondary lanes while keeping compatible secondary lanes", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:00:00.000Z"));
    const store = await makeStore("desire_airgap_live", clock, HASH_KEY);
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_ENV: "dev",
      PLATFORM_HASH_KEY: HASH_KEY,
      MARKETING_HASH_KEY: HASH_KEY,
      MARKETING_API_TOKEN: ADMIN_TOKEN,
    };

    const discoveryFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  data: {
                    id: "mixed_romance_work_1",
                    subreddit: "AskNYC",
                    title: "Single software engineer in Brooklyn tired of Hinge and dating apps",
                    selftext:
                      "Looking for a real date night at a wine bar or a Thursday trivia hangout.",
                    author: "brooklynsingle29",
                    score: 32,
                    num_comments: 9,
                    permalink: "/r/AskNYC/comments/mixed_romance_work_1/",
                  },
                },
                {
                  data: {
                    id: "social_primary_mixed_2",
                    subreddit: "AskNYC",
                    title:
                      "New in town looking for friends, supper club, book club, trivia, and board game hangout",
                    selftext:
                      "Single engineer on Hinge also hiring a developer for freelance contract.",
                    author: "brooklynsocial31",
                    score: 28,
                    num_comments: 6,
                    permalink: "/r/AskNYC/comments/social_primary_mixed_2/",
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
      discoveryFetch,
    });
    onTestFinished(() => srv.stop());

    const discRes = await fetch(`${srv.url}/api/discovery`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        city: "nyc",
        includeSources: ["reddit"],
        redditSubreddits: ["AskNYC"],
        limitPerSource: 5,
      }),
    });
    expect(discRes.status).toBe(200);
    const discBody = (await discRes.json()) as {
      ok: boolean;
      leads: Array<{
        desireLane: string;
        desireLanes: string[];
      }>;
    };
    expect(discBody.ok).toBe(true);
    expect(discBody.leads).toHaveLength(2);
    const romanceLead = discBody.leads.find((l) => l.desireLane === "soulmate_dating");
    const socialLead = discBody.leads.find((l) => l.desireLane === "ideal_friends");
    expect(romanceLead).toBeDefined();
    expect(socialLead).toBeDefined();
    if (!romanceLead || !socialLead) return;
    expect(romanceLead.desireLanes).toContain("soulmate_dating");
    expect(romanceLead.desireLanes).toContain("ideal_friends");
    expect(romanceLead.desireLanes).not.toContain("money_work");
    for (const laneA of romanceLead.desireLanes) {
      for (const laneB of romanceLead.desireLanes) {
        expect(canShareDesireData(laneA, laneB)).toBe(true);
      }
    }
    expect(socialLead.desireLanes[0]).toBe("ideal_friends");
    expect(
      socialLead.desireLanes.includes("soulmate_dating") &&
        socialLead.desireLanes.includes("money_work"),
    ).toBe(false);
    for (const laneA of socialLead.desireLanes) {
      for (const laneB of socialLead.desireLanes) {
        expect(canShareDesireData(laneA, laneB)).toBe(true);
      }
    }

    const agent = await store.upsertAgent({
      id: "agent-peon-classify-airgap",
      personaId: "peon",
      displayName: "Peon Airgap Classifier",
      appId: "peon",
      provider: "surplus",
      authMode: "api",
      sessionHealthy: true,
      dailyTurnCap: 50,
      status: "idle",
    });

    const tickRes = await fetch(`${srv.url}/api/agents/${encodeURIComponent(agent.id)}/tick`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt:
          "CLASSIFY_LANE: Hiring a staff engineer and freelance developer for a paid contract, trivia hangout or Hinge date night after",
      }),
    });
    expect(tickRes.status).toBe(200);
    const tickBody = (await tickRes.json()) as { ok: boolean; outputText: string };
    expect(tickBody.ok).toBe(true);
    const parsedRoute = JSON.parse(tickBody.outputText) as {
      primaryLane: string;
      lanes: string[];
      defaultAppId: string;
    };
    expect(parsedRoute.primaryLane).toBe("money_work");
    expect(parsedRoute.defaultAppId).toBe("peon");
    expect(parsedRoute.lanes).toContain("money_work");
    expect(parsedRoute.lanes).toContain("ideal_friends");
    expect(parsedRoute.lanes).not.toContain("soulmate_dating");

    const trajectories = await store.listLlmTrajectories({ agentId: agent.id, limit: 5 });
    expect(trajectories).toHaveLength(1);
    expect(trajectories[0]?.cached).toBe(true);
    expect(trajectories[0]?.costMicros).toBe(0);
  });

  test("registerDesireLane and canShareDesireData enforce symmetric slop.date <-> peon.biz brand isolation, core-lane immutability, and live DESIRE_LANE_REGISTRY sync", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_romance_peon_default",
          airGapGroup: "romance",
          defaultAppId: "peon",
          compatibleAppIds: ["slop"],
        }),
      ),
    ).toThrow(/peon\.biz|slop\.date/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_work_slop_default",
          airGapGroup: "economic_work",
          defaultAppId: "slop",
          compatibleAppIds: ["peon"],
        }),
      ),
    ).toThrow(/slop\.date|peon\.biz/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_work_slop_compat",
          airGapGroup: "economic_work",
          defaultAppId: "peon",
          compatibleAppIds: ["peon", "slop"],
        }),
      ),
    ).toThrow(/slop\.date|peon\.biz/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_social_mixed_slop_peon",
          airGapGroup: "social_general",
          defaultAppId: "slop",
          compatibleAppIds: ["slop", "peon"],
        }),
      ),
    ).toThrow(/slop\.date|peon\.biz/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "soulmate_dating",
          launchStatus: "launch_core",
          airGapGroup: "social_general",
          defaultAppId: "friends",
          compatibleAppIds: ["friends"],
        }),
      ),
    ).toThrow(/core desire lane/i);

    const registered = registerDesireLane(
      makeCustomLane({
        id: "curated_slop_supper",
        airGapGroup: "high_trust_curated",
        defaultAppId: "slop",
        compatibleAppIds: ["slop"],
      }),
    );
    expect(DESIRE_LANE_REGISTRY[registered.id]).toEqual(registered);
    expect(canShareDesireData("curated_slop_supper", "money_work")).toBe(false);
    expect(canShareDesireData("money_work", "curated_slop_supper")).toBe(false);
    expect(canShareDesireData("curated_slop_supper", "peon_gigs")).toBe(false);
    expect(canShareDesireData("curated_slop_supper", "ideal_friends")).toBe(true);

    const clock = new SimClock(Date.parse("2026-12-13T18:30:00.000Z"));
    const store = await makeStore("desire_registry_api", clock, HASH_KEY);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        PLATFORM_ENV: "dev",
        PLATFORM_HASH_KEY: HASH_KEY,
        MARKETING_HASH_KEY: HASH_KEY,
        MARKETING_API_TOKEN: ADMIN_TOKEN,
      },
    });
    onTestFinished(() => srv.stop());

    const lanesRes = await fetch(`${srv.url}/api/desire-lanes`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(lanesRes.status).toBe(200);
    const lanesBody = (await lanesRes.json()) as {
      lanes: Array<{ id: string; defaultAppId: string }>;
    };
    expect(lanesBody.lanes.some((l) => l.id === "curated_slop_supper")).toBe(true);
    expect(lanesBody.lanes.some((l) => l.id === "bad_romance_peon_default")).toBe(false);
  });

  test("registerDesireLane enforces teenEligible <-> minMemberAge === 13 consistency and blocks teen routing to slop.date, peon.biz, or high_trust_curated", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_minor_romance_flag_mismatch",
          minMemberAge: 13,
          teenEligible: false,
          airGapGroup: "romance",
          defaultAppId: "slop",
          compatibleAppIds: ["slop"],
        }),
      ),
    ).toThrow(/teen|minMemberAge/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_adult_age_teen_true",
          minMemberAge: 18,
          teenEligible: true,
          airGapGroup: "social_general",
          defaultAppId: "friends",
          compatibleAppIds: ["friends"],
        }),
      ),
    ).toThrow(/teen|minMemberAge/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_teen_curated_group",
          minMemberAge: 13,
          teenEligible: true,
          airGapGroup: "high_trust_curated",
          defaultAppId: "ntwrk",
          compatibleAppIds: ["ntwrk"],
        }),
      ),
    ).toThrow(/platonic social\/friendship/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_teen_slop_app",
          minMemberAge: 13,
          teenEligible: true,
          airGapGroup: "social_general",
          defaultAppId: "slop",
          compatibleAppIds: ["slop"],
        }),
      ),
    ).toThrow(/slop\.date|peon\.biz|adult-only/i);

    expect(() =>
      registerDesireLane(
        makeCustomLane({
          id: "bad_teen_peon_compat",
          minMemberAge: 13,
          teenEligible: true,
          airGapGroup: "social_general",
          defaultAppId: "friends",
          compatibleAppIds: ["friends", "peon"],
        }),
      ),
    ).toThrow(/slop\.date|peon\.biz|adult-only/i);

    const clock = new SimClock(Date.parse("2026-12-13T19:00:00.000Z"));
    const store = await makeStore("desire_teen_safety_api", clock, HASH_KEY);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        PLATFORM_ENV: "dev",
        PLATFORM_HASH_KEY: HASH_KEY,
        MARKETING_HASH_KEY: HASH_KEY,
        MARKETING_API_TOKEN: ADMIN_TOKEN,
      },
    });
    onTestFinished(() => srv.stop());

    const lanesRes = await fetch(`${srv.url}/api/desire-lanes`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(lanesRes.status).toBe(200);
    const lanesBody = (await lanesRes.json()) as {
      lanes: Array<{
        id: string;
        minMemberAge: number;
        teenEligible: boolean;
        airGapGroup: string;
        defaultAppId: string;
        compatibleAppIds: string[];
      }>;
    };
    for (const lane of lanesBody.lanes) {
      if (lane.minMemberAge === 13 || lane.teenEligible) {
        expect(lane.minMemberAge).toBe(13);
        expect(lane.teenEligible).toBe(true);
        expect(lane.airGapGroup).toBe("social_general");
        expect(lane.defaultAppId).not.toBe("slop");
        expect(lane.defaultAppId).not.toBe("peon");
        expect(lane.compatibleAppIds).not.toContain("slop");
        expect(lane.compatibleAppIds).not.toContain("peon");
      }
    }
  });

  test("registerDesireLane pins core builtin compatibleAppIds and minMemberAge/teenEligible and blocks direct DESIRE_LANE_REGISTRY or input-array mutation", () => {
    const builtinSoulmate = requireDesireLane("soulmate_dating");
    expect(() =>
      registerDesireLane({
        ...builtinSoulmate,
        compatibleAppIds: ["slop", "friends"],
      }),
    ).toThrow(/core desire lane/i);
    expect(getDesireLane("soulmate_dating")?.compatibleAppIds).toEqual(["slop"]);
    expect(DESIRE_LANE_REGISTRY.soulmate_dating?.compatibleAppIds).toEqual(["slop"]);

    const builtinWork = requireDesireLane("money_work");
    expect(() =>
      registerDesireLane({
        ...builtinWork,
        compatibleAppIds: ["peon"],
      }),
    ).toThrow(/core desire lane/i);
    expect(getDesireLane("money_work")?.compatibleAppIds).toEqual(["peon", "ntwrk"]);

    const builtinFriends = requireDesireLane("ideal_friends");
    expect(() =>
      registerDesireLane({
        ...builtinFriends,
        compatibleAppIds: ["friends"],
      }),
    ).toThrow(/core desire lane/i);
    expect(() =>
      registerDesireLane({
        ...builtinFriends,
        minMemberAge: 18,
        teenEligible: false,
      }),
    ).toThrow(/core desire lane/i);
    expect(getDesireLane("ideal_friends")?.compatibleAppIds).toEqual(["friends", "ntwrk"]);
    expect(getDesireLane("ideal_friends")?.minMemberAge).toBe(13);
    expect(getDesireLane("ideal_friends")?.teenEligible).toBe(true);
    expect(DESIRE_LANE_REGISTRY.ideal_friends?.compatibleAppIds).toEqual(["friends", "ntwrk"]);
    expect(DESIRE_LANE_REGISTRY.ideal_friends?.minMemberAge).toBe(13);
    expect(DESIRE_LANE_REGISTRY.ideal_friends?.teenEligible).toBe(true);

    try {
      const updatedFriendsCopy = registerDesireLane({
        ...builtinFriends,
        pitchHook: "Meet 3 vetted neighbors Thursday evening.",
      });
      expect(updatedFriendsCopy.pitchHook).toBe("Meet 3 vetted neighbors Thursday evening.");
      expect(DESIRE_LANE_REGISTRY.ideal_friends?.pitchHook).toBe(
        "Meet 3 vetted neighbors Thursday evening.",
      );
    } finally {
      registerDesireLane(builtinFriends);
    }
    expect(DESIRE_LANE_REGISTRY.ideal_friends?.pitchHook).toBe(builtinFriends.pitchHook);

    const callerCompatApps: BrandAppId[] = ["slop"];
    const frozenCustom = registerDesireLane(
      makeCustomLane({
        id: "frozen_slop_salon",
        airGapGroup: "high_trust_curated",
        defaultAppId: "slop",
        compatibleAppIds: callerCompatApps,
      }),
    );
    callerCompatApps.push("peon");
    expect(frozenCustom.compatibleAppIds).toEqual(["slop"]);
    expect(getDesireLane("frozen_slop_salon")?.compatibleAppIds).toEqual(["slop"]);
    expect(canShareDesireData("frozen_slop_salon", "money_work")).toBe(false);

    expect(() => {
      (DESIRE_LANE_REGISTRY as Record<string, DesireLaneSpec>).ideal_friends = frozenCustom;
    }).toThrow(TypeError);
    expect(() => {
      delete (DESIRE_LANE_REGISTRY as Record<string, DesireLaneSpec>).frozen_slop_salon;
    }).toThrow(TypeError);
    expect(() => Object.preventExtensions(DESIRE_LANE_REGISTRY)).toThrow(TypeError);
    expect(() => Object.freeze(DESIRE_LANE_REGISTRY)).toThrow(TypeError);
    expect(DESIRE_LANE_REGISTRY.ideal_friends?.id).toBe("ideal_friends");
    expect(DESIRE_LANE_REGISTRY.frozen_slop_salon).toEqual(frozenCustom);
  });
});
