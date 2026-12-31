import { describe, expect, test } from "vitest";
import { DAY, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import {
  CompositeExternalRecProvider,
  SimulatedExternalProvider,
  type ExternalRecProvider,
} from "../../platform/src/external-recs/index.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { ExternalFallbackOrchestrator } from "../service/fallback.ts";

const START = Date.UTC(2026, 11, 7, 15);
const NAMES = ["alpha", "bravo", "cobalt", "delta", "ember", "falcon", "garnet", "harbor", "indigo", "juniper", "kestrel", "lumen", "marble", "nectar", "onyx", "pepper", "quartz", "raven", "saffron", "tundra", "umber", "velvet", "willow", "xenon", "yarrow", "zephyr", "acorn", "birch", "cedar", "dune", "elm", "fjord", "grove", "heath", "iris", "jade", "kelp", "lotus", "moss", "nova"];
const ROLES = ["Data analyst", "Barista", "Line cook", "Dog walker", "Tutor", "Bike mechanic", "Copy editor", "Event usher", "Gardener", "Photographer"];

describe.skipIf(!pgAvailable)("external fallback past the first twenty recommendations", () => {
  test("a member who dismissed twenty jobs still gets the other jobs in the pool", async () => {
    const url = await migratedDb("ext_fallback_past_twenty");
    const sql = new SQL({ url, max: 4 });
    const clock = new SimClock(START);
    const job = (provider: "public_ats" | "adzuna", name: string, i: number) => ({
      id: `${provider}-${name}`,
      provider,
      kind: "ExtJobOrGig" as const,
      domain: "career" as const,
      title: `${ROLES[i % ROLES.length]} at ${name[0]!.toUpperCase()}${name.slice(1)} ${["Studio", "Labs", "Kitchen", "Co-op"][i % 4]} number ${i}`,
      summary: `${name} ${ROLES[i % ROLES.length]} part-time role ${i * 7} hours ${name.repeat(2)}`,
      url: `https://boards.greenhouse.io/${name}/jobs/${1000 + i}`,
      tags: ["data"],
      ttlMs: 60 * DAY,
    });
    // Two job boards, each answering at most the limit it is asked for (20), like the real career providers.
    const board = (id: "public_ats" | "adzuna", names: readonly string[], offset: number): ExternalRecProvider => {
      const sim = new SimulatedExternalProvider();
      return {
        id,
        supportedDomains: ["career"],
        supportedKinds: ["ExtJobOrGig"],
        allowsMinors: false,
        pacing: sim.pacing,
        isConfigured: () => true,
        fetchCandidates: async query => ({
          ok: true,
          provider: id,
          status: 200,
          candidates: names.map((name, i) => job(id, name, offset + i)).slice(0, query.limit),
        }),
      };
    };
    const provider = new CompositeExternalRecProvider({
      clock,
      providers: [board("public_ats", NAMES.slice(0, 20), 0), board("adzuna", NAMES.slice(20, 40), 20)],
      allowLiveNetwork: false,
    });
    const orch = new ExternalFallbackOrchestrator({ provider, clock, env: { NODE_ENV: "test" } });
    const app = "career";
    const member = "mem_past_twenty" as MemberId;
    const shown = new Set<string>();
    const emptyWithBudget: number[] = [];
    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values (${app}, ${member}, 'Ada', 'nyc', 31)`;
      for (let day = 0; day < 21; day++) {
        await sql.begin(async tx => {
          await tx`select set_config('app.current_app', ${app}, true)`;
          const db = tx as unknown as SQL;
          const budget = await orch.checkBudget(db, app, member);
          const res = await orch.fetchRecommendations(db, {
            appId: app, memberId: member, memberAge: 31, city: "nyc", domain: "career", kind: "ExtJobOrGig",
            candidateTags: ["data"], inNetworkCount: 0, hoursWaited: 48, memberRequested: true, limit: 3,
          });
          if (budget > 0 && res.recs.length === 0) emptyWithBudget.push(day);
          for (const rec of res.recs) {
            shown.add(rec.id);
            await orch.recordVerifiedMemberFeedback(db, { appId: app, memberId: member, memberAge: 31, recId: rec.id, action: "dismissed" });
          }
        });
        clock.advance(DAY);
      }
      console.log(`jobs the member got: ${shown.size}; days with budget left but no options: [${emptyWithBudget.join(", ")}]`);
      expect.soft(emptyWithBudget).toEqual([]);
      expect(shown.size).toBeGreaterThan(20);
    } finally {
      await sql.end({ timeout: 2 });
      await dropDb(url);
    }
  }, 120_000);
});
