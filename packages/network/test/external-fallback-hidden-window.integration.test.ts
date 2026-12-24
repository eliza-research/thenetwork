import { describe, expect, test } from "vitest";
import {
  DAY,
  SimClock,
  type ExternalRecommendation,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { CompositeExternalRecProvider } from "../../platform/src/external-recs/composite.ts";
import type {
  CompositeExternalRecResult,
  ExternalRecProvider,
  ExternalRecProviderResult,
  ExternalRecQueryOptions,
} from "../../platform/src/external-recs/types.ts";
import { ExternalFallbackOrchestrator } from "../service/fallback.ts";

const REPLAY_RECEIVED_AT = Date.UTC(2026, 11, 13, 12, 0, 0);
const NOW = REPLAY_RECEIVED_AT + 2 * 3600_000;
const APP = "friendship";
const MEMBER = "mem_hidden_window";

function rec(id: string, tags: readonly string[]): ExternalRecommendation {
  return {
    id,
    provider: "luma",
    kind: "ExtPublicEvent",
    domain: "friendship",
    city: "nyc",
    title: `Event ${id}`,
    summary: `Public event ${id}`,
    url: `https://lu.ma/${id}`,
    venue: "Domino Park",
    audienceCeiling: "AudienceAdult18",
    vettedAllAges: false,
    tags,
    attribution: "Luma",
    simHashHex: "0".repeat(16),
    fetchedAt: NOW,
    expiresAt: NOW + DAY,
  };
}

const HIDDEN = Array.from({ length: 20 }, (_, i) => rec(`hidden-${i}`, ["music", "dinner"]));
const FRESH = [rec("fresh-1", ["music"]), rec("fresh-2", ["music"]), rec("fresh-3", ["music"])];

const lumaStub: ExternalRecProvider = {
  id: "luma",
  supportedDomains: ["friendship"],
  supportedKinds: ["ExtPublicEvent"],
  allowsMinors: false,
  pacing: {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 3600_000,
    staleWhileRevalidateMs: 600_000,
    providerLimitPerHour: 100,
    cityLimitPerHour: 100,
    burst: 10,
    maxConcurrency: 2,
    maxResponseBytes: 512 * 1024,
    timeoutMs: 5000,
  },
  isConfigured: () => true,
  async fetchCandidates(_query: SanitizedExternalQuery): Promise<ExternalRecProviderResult> {
    return { ok: true, provider: "luma", candidates: [], status: 200 };
  },
};

class RankedProvider extends CompositeExternalRecProvider {
  readonly limits: number[] = [];

  override async query(opts: ExternalRecQueryOptions): Promise<CompositeExternalRecResult> {
    const limit = opts.limit ?? 0;
    this.limits.push(limit);
    return {
      ok: true,
      items: [...HIDDEN, ...FRESH].slice(0, limit),
      cacheHit: false,
      staleServed: false,
      providersCalled: ["luma"],
      rejectedCount: 0,
    };
  }
}

async function withWorld(
  name: string,
  run: (ctx: { sql: SQL; orchestrator: ExternalFallbackOrchestrator; provider: RankedProvider }) => Promise<void>,
): Promise<void> {
  const url = await migratedDb(name);
  const sql = new SQL({ url, max: 4 });
  const clock = new SimClock(NOW);
  try {
    await sql`
      insert into network.members (app_id, id, name, home_city, age)
      values (${APP}, ${MEMBER}, 'Maya', 'nyc', 29)
    `;
    for (const item of HIDDEN) {
      await sql`
        insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, action, created_at)
        values (${APP}, ${MEMBER}, ${item.id}, 'luma', 'friendship', 'nyc', 'dismissed', ${new Date(REPLAY_RECEIVED_AT - DAY)})
      `;
    }
    const provider = new RankedProvider({ providers: [lumaStub], clock });
    const orchestrator = new ExternalFallbackOrchestrator({ provider, clock });
    await run({ sql, orchestrator, provider });
  } finally {
    await sql.end({ timeout: 2 });
    await dropDb(url);
  }
}

function scoped<T>(sql: SQL, run: (tx: SQL) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`select set_config('app.current_app', ${APP}, true)`;
    return run(tx as unknown as SQL);
  });
}

const INPUT = {
  appId: APP,
  memberId: MEMBER,
  city: "nyc",
  domain: "friendship",
  kind: "ExtPublicEvent",
  memberAge: 29,
  candidateTags: ["music", "dinner"],
  inNetworkCount: 0,
  hoursWaited: 48,
  limit: 3,
} as const;

describe.skipIf(!pgAvailable)("external fallback reads past recommendations hidden for the member", () => {
  test("fetch, estimate and replay skip hidden items and keep later-shown items eligible in replay", async () => {
    await withWorld("external_fallback_hidden_window", async ({ sql, orchestrator, provider }) => {
      const estimate = await scoped(sql, (tx) => orchestrator.estimateBestExternalRecScore(INPUT, tx));
      expect(estimate).toBe(770);

      const first = await scoped(sql, (tx) => orchestrator.fetchRecommendations(tx, INPUT));
      expect(first.recs.map((r) => r.id)).toEqual(["fresh-1", "fresh-2", "fresh-3"]);

      const replay = await scoped(sql, (tx) =>
        orchestrator.fetchRecommendations(tx, { ...INPUT, replay: true, replayReceivedAt: REPLAY_RECEIVED_AT }),
      );
      expect(replay.recs.map((r) => r.id)).toEqual(["fresh-1", "fresh-2", "fresh-3"]);
      expect(provider.limits).toEqual([23, 26, 26]);
    });
  });
});
