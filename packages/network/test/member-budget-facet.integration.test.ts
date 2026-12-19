import { describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock, type SanitizedExternalQuery } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { CompositeExternalRecProvider } from "../../platform/src/external-recs/composite.ts";
import type {
  ExternalRecFetchContext,
  ExternalRecProvider,
  ExternalRecProviderResult,
} from "../../platform/src/external-recs/types.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { ExternalFallbackOrchestrator } from "../service/fallback.ts";
import { NetworkService } from "../service/service.ts";

const T = 120_000;
const WED_14_NYC = Date.UTC(2026, 9, 14, 18, 0, 0);

function makePricedEventsProvider(): ExternalRecProvider {
  return {
    id: "luma",
    supportedDomains: ["friendship", "love"],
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
    async fetchCandidates(query: SanitizedExternalQuery, ctx: ExternalRecFetchContext): Promise<ExternalRecProviderResult> {
      const now = ctx.clock.now();
      const candidates = Array.from({ length: 5 }, (_, i) => ({
        id: `luma-priced-${i + 1}`,
        provider: "luma" as const,
        kind: "ExtPublicEvent" as const,
        domain: query.domain,
        title: `Riverside Pottery Social #${i + 1}`,
        summary: `Public pottery social in Williamsburg (#${i + 1}).`,
        url: `https://lu.ma/riverside-pottery-${i + 1}`,
        venue: "Domino Park",
        startsAt: now + (i + 1) * DAY,
        priceCents: 2500,
        tags: ["running", "dinner", "social"],
        vettedAllAges: false,
        ttlMs: 3600_000,
      }));
      return { ok: true, provider: "luma", candidates, status: 200 };
    },
  };
}

describe.skipIf(!pgAvailable)("member budget facet in the fallback delivery loop", () => {
  test("a member whose boundary facet says max $1,500 still gets a priced external rec above $1 (spec/externalFallback.md, \"Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets\")", async () => {
    const dbUrl = await migratedDb("member_budget_facet");
    const sql = new SQL({ url: dbUrl, max: 4 });
    const clock = new SimClock(WED_14_NYC);
    const provider = new CompositeExternalRecProvider({ providers: [makePricedEventsProvider()], clock });
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        NETWORK_EXTERNAL_FALLBACK: "1",
      },
      networks: [{ id: "friendship:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      fallback: new ExternalFallbackOrchestrator({ provider, clock }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const rt = svc.runtimeFor("friendship")!;
      const joined = await svc.accounts.join(APPS.friendship, { e164: "+12125550231", personId: null }, {
        firstName: "Maya", age: 29, homeCity: "nyc", neighborhood: "Williamsburg", consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      expect(joined.ok).toBe(true);
      if (!joined.ok) return;
      const memberId = joined.membership.memberId;

      await rt.scoped(async tx => {
        await tx`
          insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance)
          values
            ('fac-budget-comma', 'friendship', ${memberId}, 'boundary', 'max $1,500 for a venue', array['budget'], 'confirmed', 'matchable', 'member', 'said'),
            ('fac-interest-running', 'friendship', ${memberId}, 'interest', 'running and dinner with new people', array['running', 'dinner', 'social'], 'confirmed', 'matchable', 'member', 'said')
          on conflict do nothing
        `;
      });

      await rt.unitOfWork(n => {
        const net = n as unknown as { members: Map<string, { stage: string; verified?: boolean }>; dirty: boolean };
        const m = net.members.get(memberId);
        if (m) {
          m.stage = "active";
          m.verified = true;
          net.dirty = true;
        }
      });

      clock.advance(36 * HOUR);
      const delivered = await svc.proactiveColdStartFallbackTick(rt);
      expect(delivered).toBeGreaterThanOrEqual(1);

      const messages = await sql<{ body: string }[]>`
        select body from network.messages
        where app_id = 'friendship' and member_id = ${memberId}
      `;
      expect(messages.some(m => m.body.includes("Riverside Pottery Social"))).toBe(true);
    } finally {
      await svc.close();
      await sql.close();
      await dropDb(dbUrl);
    }
  }, T);
});
