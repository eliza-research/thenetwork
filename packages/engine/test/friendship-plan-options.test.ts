import { describe, expect, test } from "vitest";
import { DAY, fromLocal, HOUR, type Facet, type Member, type Presence } from "@thenetwork/core";
import { DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS, friendshipPack, localEmbed, planFriendshipWeek, resolveConfig, World, type EngineInput } from "../src/index.ts";
import type { Venue } from "../src/packs/network/activities.ts";
import type { PlanEvidence } from "../src/plans.ts";

const NOW = fromLocal(2026, 11, 16, 9, "America/New_York");
describe("friendship plan time options", () => {
  test("never offers an option that starts before the probe can book it", () => {
    const ids = ["m1","m2","m3","m4","m5","m6","m7","m8"];
    const members: Member[] = ids.map(id => ({ id, name: id, homeCity: "nyc", state: "normal", joinedAt: NOW-14*DAY, age: 28, unansweredProactive: 0,
      prefs: { categoriesOptIn: ["social","hobby"], quietHours: [22,8], romanceOptIn: false, formats: ["one_to_one","small_group"], maxTravelMinutes: 45, onlyWhenAsked: false } }));
    const facets: Facet[] = ids.flatMap((id,i)=>[
      { id:`int-${i}`, memberId:id, kind:"interest" as const, value:"board games and coffee", tags:["coffee","board_games","friendship:gender:woman","friendship:open_gender:anyone","friendship:free:sat_pm"], scope:"matchable" as const, provenance:"said" as const, confidence:0.9 },
      { id:`ver-${i}`, memberId:id, kind:"fact" as const, value:"verified", tags:["verify:age:pass","verify:liveness:pass"], scope:"agent_private" as const, provenance:"inferred" as const, confidence:1 },
    ]);
    const presence: Presence[] = ids.map(id=>({memberId:id,city:"nyc",type:"home",areas:["SoHo"]}));
    const inp: EngineInput = { now:NOW, members, facets, intents:[], presence, edges:[["m1","m2"],["m1","m3"],["m2","m3"]].map(([a,b])=>({from:a!,to:b!,type:"would_interact_again" as const,strength:1,explicit:true,createdAt:NOW-2*DAY})), recentProposals:[] };
    const w = new World(inp, resolveConfig({seed:1}), localEmbed, friendshipPack);
    const evidence = new Map<string,PlanEvidence>(ids.map(id=>[id,{memberId:id,standing:[{byDay:[2,6],startHour:8,endHour:22,source:"onboarding",statedAt:NOW-DAY}],history:[],quietHours:[22,8],tz:"America/New_York"}]));
    const venue: Venue = { id:"cafe", city:"nyc", area:"SoHo", name:"Cafe", activities:["coffee_crawl","board_game_cafe","restaurant_dinner"], priceTier:1, ageMin:0, hours:{weekday:[8,22],weekend:[8,22]}, public:true, source:"curated", allAges:true, adultPlans:true, alcoholOptional:true, isBarOnly:false, isAlcoholCentric:false, noiseLevel:"conversational", safetyScore:9, transitScore:4, walkInGroupCapacity:12 };
    const week = planFriendshipWeek(w,{now:NOW,city:"nyc",tz:"America/New_York",evidence,venues:[venue],crews:[],outcomes:[{planId:"prev",activityId:"board_game_cafe",venueId:"cafe",city:"nyc",at:fromLocal(2026,11,14,19,"America/New_York"),attended:["m1","m2","m3"],positive:["m1","m2","m3"],recurringWant:[]}],offered:[]},DEFAULT_FRIENDSHIP_POLICY,FRIENDSHIP_PLANS);
    const all=[...week.sessions,...week.offers.map(o=>o.first),...week.repeats,...week.plans,...week.partners];
    // The Saturday crew offer used to also offer the preceding Tuesday, which
    // starts before its Friday probe deadline.
    expect(week.offers.length).toBeGreaterThan(0);
    expect(all.length).toBeGreaterThan(0);
    for (const p of all) for (const o of p.options) expect(o.start - FRIENDSHIP_PLANS.deadlineBeforeStartHours*HOUR).toBeGreaterThanOrEqual(p.probeDeadline);
  });
});
