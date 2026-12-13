// spec/marketingPolicy.md, "Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake"; spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { createApolloEnrichmentAdapter } from "../src/adapters/apollo.ts";
import { MockNetworkCoreBridge, type NetworkCoreBridge } from "../src/network-bridge.ts";
import { canonicalContactHashes, keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

function mustHash(
  kind: "email" | "handle" | "phone",
  value: string,
  env: Record<string, string | undefined>,
): string {
  const digest = keyedContactHash(kind, value, env);
  if (!digest) throw new Error(`Expected keyedContactHash for ${kind}:${value}`);
  return digest;
}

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

async function startApolloTwinServer(
  handler: (path: string, body: Record<string, unknown>) => { status?: number; payload: unknown },
): Promise<{ url: string; requests: Array<{ path: string; body: Record<string, unknown> }>; close: () => Promise<void> }> {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({ path: reqUrl.pathname, body: parsed });
      const out = handler(reqUrl.pathname, parsed);
      res.statusCode = out.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out.payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("Apollo enrichment cross-surface contact safety and per-campaign credit gates", () => {
  test("POST /api/apollo/enrich and POST /api/vips/pipeline/run block cross-channel HumanPartners, returned suppressed LinkedIn/unverified emails, and post-cache LinkedIn suppressions", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T14:00:00.000Z"));
    const hashKey = "apollo-contact-safety-key-32bytes!";
    const twin = await startApolloTwinServer((path, body) => {
      if (path === "/ops/apollo/v1/mixed_people/api_search") {
        return {
          payload: {
            people: [
              {
                id: "ap-li-stop",
                first_name: "Maya",
                last_name: "Chen",
                title: "Co-Founder & CEO",
                organization: { name: "Foundry Systems", primary_domain: "foundry.io" },
                has_email: true,
              },
              {
                id: "ap-unverified-minor",
                first_name: "Leo",
                last_name: "Builder",
                title: "Co-Founder & CTO",
                organization: { name: "Orbit Labs", primary_domain: "orbitlabs.io" },
                has_email: true,
              },
            ],
          },
        };
      }
      if (path === "/ops/apollo/v1/people/match") {
        const id = typeof body.id === "string" ? body.id : "";
        if (id === "ap-li-stop") {
          return {
            payload: {
              person: {
                id: "ap-li-stop",
                first_name: "Maya",
                last_name: "Chen",
                name: "Maya Chen",
                title: "Co-Founder & CEO",
                organization: { name: "Foundry Systems", primary_domain: "foundry.io" },
                linkedin_url: "https://uk.linkedin.com/in/maya-chen?trk=public_profile",
                email: "maya@foundry.io",
                email_status: "verified",
                city: "New York",
              },
            },
          };
        }
        if (id === "ap-unverified-minor") {
          return {
            payload: {
              person: {
                id: "ap-unverified-minor",
                first_name: "Leo",
                last_name: "Builder",
                name: "Leo Builder",
                title: "Co-Founder & CTO",
                organization: { name: "Orbit Labs", primary_domain: "orbitlabs.io" },
                linkedin_url: "https://www.linkedin.com/in/leo-builder",
                email: "leo.minor@gmail.com",
                email_status: "verified",
                city: "New York",
              },
            },
          };
        }
        if (id === "ap-clean-cache") {
          return {
            payload: {
              person: {
                id: "ap-clean-cache",
                first_name: "Nina",
                last_name: "Patel",
                name: "Nina Patel",
                title: "General Partner",
                organization: { name: "Northstar Ventures", primary_domain: "northstar.vc" },
                linkedin_url: "https://www.linkedin.com/in/nina-patel",
                email: "nina@northstar.vc",
                email_status: "verified",
                city: "New York",
              },
            },
          };
        }
        const email = typeof body.email === "string" ? body.email : "unexpected@helios.io";
        return {
          payload: {
            person: {
              id: "ap-unexpected",
              first_name: "Unexpected",
              last_name: "Match",
              name: "Unexpected Match",
              title: "Founder",
              organization: { name: "Helios", primary_domain: "helios.io" },
              email,
              email_status: "verified",
              city: "New York",
            },
          },
        };
      }
      return { status: 404, payload: { error: "not_found" } };
    });
    onTestFinished(() => twin.close());

    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_MOCK_BASE_URL: twin.url,
    };
    const store = await makeStore("apollo_safety", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-apollo-safety",
      name: "NYC Apollo Safety",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      status: "active",
    });

    // 1. Pre-enrichment: SMS-keyed stopped HumanPartner and underage HumanPartner matched by contactEmail
    //    must fail closed BEFORE calling /people/match or spending credits.
    await store.upsertHuman({
      handleOrEmailHmac: mustHash("phone", "+12125550111", env),
      displayLabel: "SMS Stopped Founder",
      contactEmail: "sms.stopped@helios.io",
      channel: "sms_opted_in",
      role: "vip",
      city: "nyc",
      stopped: true,
    });
    await store.upsertHuman({
      handleOrEmailHmac: mustHash("phone", "+12125550112", env),
      displayLabel: "Underage Founder",
      contactEmail: "teen.founder@helios.io",
      channel: "sms_opted_in",
      role: "applicant",
      city: "nyc",
      lowestAge: 16,
    });

    const smsStoppedRes = await fetch(`${srv.url}/api/apollo/enrich`, {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: campaign.id, email: "sms.stopped@helios.io" }),
    });
    expect(smsStoppedRes.status).toBe(403);
    expect(await smsStoppedRes.json()).toMatchObject({
      ok: false,
      creditsSpent: 0,
      person: null,
      blockedReason: "apollo_contact_suppressed",
    });

    const teenHumanRes = await fetch(`${srv.url}/api/apollo/enrich`, {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: campaign.id, email: "teen.founder@helios.io" }),
    });
    expect(teenHumanRes.status).toBe(403);
    expect(await teenHumanRes.json()).toMatchObject({
      ok: false,
      creditsSpent: 0,
      person: null,
      blockedReason: "apollo_minor_suppressed",
    });
    expect(twin.requests.filter((r) => r.path.endsWith("/people/match"))).toHaveLength(0);

    // 2. Post-enrichment: returned LinkedIn URL ("linkedin:maya-chen" opted out) and unverified/consumer
    //    email ("leo.minor@gmail.com" minor-suppressed, where workEmail is null) must block enrichment
    //    and prevent POST /api/vips/pipeline/run from persisting VipProspect rows.
    await store.recordContactSuppression({
      contactHash: mustHash("handle", "linkedin:maya-chen", env),
      reason: "social_polite_refusal",
      sourceChannel: "linkedin",
      isMinor: false,
    });
    await store.recordContactSuppression({
      contactHash: mustHash("email", "leo.minor@gmail.com", env),
      reason: "minor_self_disclosed",
      sourceChannel: "email",
      isMinor: true,
    });

    const pipeRes = await fetch(`${srv.url}/api/vips/pipeline/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        campaignId: campaign.id,
        city: "nyc",
        maxEnrich: 5,
        minPrestigeScore: 0,
      }),
    });
    expect(pipeRes.status).toBe(200);
    const pipeJson = (await pipeRes.json()) as {
      persistedCount: number;
      items: Array<{ skippedReason?: string; prospect: unknown }>;
    };
    expect(pipeJson.persistedCount).toBe(0);
    expect(await store.listVipProspects({ campaignId: campaign.id })).toHaveLength(0);
    expect(pipeJson.items.map((i) => i.skippedReason).sort()).toEqual([
      "apollo_contact_suppressed",
      "apollo_minor_suppressed",
    ]);

    // 3. Cache re-validation: a previously cached verified-email match must fail closed with
    //    apollo_minor_suppressed and purge cache when the person's LinkedIn handle is later suppressed.
    const cleanFirstRes = await fetch(`${srv.url}/api/apollo/enrich`, {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: campaign.id, apolloPersonId: "ap-clean-cache" }),
    });
    expect(cleanFirstRes.status).toBe(200);
    expect(await cleanFirstRes.json()).toMatchObject({
      ok: true,
      cacheHit: false,
      creditsSpent: 1,
      person: { workEmail: "nina@northstar.vc" },
    });

    await store.recordContactSuppression({
      contactHash: mustHash("handle", "linkedin:nina-patel", env),
      reason: "late_minor_report",
      sourceChannel: "linkedin",
      isMinor: true,
    });

    const cachedAfterLiMinorRes = await fetch(`${srv.url}/api/apollo/enrich`, {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: campaign.id, apolloPersonId: "ap-clean-cache" }),
    });
    expect(cachedAfterLiMinorRes.status).toBe(403);
    expect(await cachedAfterLiMinorRes.json()).toMatchObject({
      ok: false,
      cacheHit: true,
      creditsSpent: 0,
      person: null,
      blockedReason: "apollo_minor_suppressed",
    });
  });

  test("POST /api/apollo/search persists minor-cue suppressions across canonical LinkedIn hashes and filters suppressed or bridge-fenced candidates", async () => {
    const clock = new SimClock(Date.parse("2026-12-13T15:00:00.000Z"));
    const hashKey = "apollo-search-safety-key-32bytes!";
    const twin = await startApolloTwinServer((path) => {
      if (path === "/ops/apollo/v1/mixed_people/api_search") {
        return {
          payload: {
            people: [
              {
                id: "ap-hs-1",
                first_name: "Jayden",
                last_name: "Park",
                title: "High school junior",
                organization: { name: "Stuyvesant High School", primary_domain: "stuy.edu" },
                linkedin_url: "https://www.linkedin.com/in/jayden-hs",
                has_email: true,
              },
              {
                id: "ap-sup-search",
                first_name: "priya",
                last_name: "nair",
                title: "General Partner",
                organization: { name: "Mercer Capital", primary_domain: "mercercap.vc" },
                linkedin_url: "https://www.linkedin.com/in/opted-out-gp",
                has_email: true,
              },
              {
                id: "ap-fenced-search",
                first_name: "Marcus",
                last_name: "Cole",
                title: "Co-Founder",
                organization: { name: "Relay Works", primary_domain: "relayworks.io" },
                linkedin_url: "https://www.linkedin.com/in/fenced-member",
                has_email: true,
              },
              {
                id: "ap-eligible-1",
                first_name: "Elena",
                last_name: "Vance",
                title: "Co-Founder & CTO",
                organization: { name: "Helios Systems", primary_domain: "heliossystems.io" },
                linkedin_url: "https://www.linkedin.com/in/elena-ok",
                has_email: true,
              },
            ],
          },
        };
      }
      return {
        payload: {
          person: {
            id: "ap-hs-1",
            first_name: "Jayden",
            last_name: "Park",
            name: "Jayden Park",
            title: "Builder",
            organization: { name: "Side Project", primary_domain: "sideproject.dev" },
            linkedin_url: "https://www.linkedin.com/in/jayden-hs",
            email: "jayden@sideproject.dev",
            email_status: "verified",
            city: "New York",
          },
        },
      };
    });
    onTestFinished(() => twin.close());

    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_MOCK_BASE_URL: twin.url,
    };
    const store = await makeStore("apollo_search_safety", clock, hashKey);
    const fencedSlugHashes = new Set(
      canonicalContactHashes("handle", "https://www.linkedin.com/in/fenced-member", env, "linkedin"),
    );
    const baseBridge = new MockNetworkCoreBridge({ clock, env });
    const bridge: NetworkCoreBridge = {
      checkContactFence: (query) => {
        if (
          query.handle === "fenced-member" ||
          (query.handleHash && fencedSlugHashes.has(query.handleHash))
        ) {
          return Promise.resolve({
            allowed: false,
            globallyStopped: true,
            knownMinor: false,
            banned: false,
            recycledHold: false,
            reason: "platform_globally_stopped",
            source: "platform_pg",
          });
        }
        return Promise.resolve({
          allowed: true,
          globallyStopped: false,
          knownMinor: false,
          banned: false,
          recycledHold: false,
          source: "platform_pg",
        });
      },
      getDemandAndPressure: () => baseBridge.getDemandAndPressure(),
      getSupplyDemandK5: () => baseBridge.getSupplyDemandK5(),
      shouldThrottleIntake: () => baseBridge.shouldThrottleIntake(),
      getVenueClosureSignals: () => baseBridge.getVenueClosureSignals(),
      recordOperationalCost: () => baseBridge.recordOperationalCost(),
      recordCostLedgerEntry: () => baseBridge.recordCostLedgerEntry(),
      ping: () => baseBridge.ping(),
    };

    await store.recordContactSuppression({
      contactHash: mustHash("handle", "linkedin:opted-out-gp", env),
      reason: "user_stop",
      sourceChannel: "linkedin",
      isMinor: false,
    });

    const srv = await createMarketingServer({
      store,
      bridge,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-apollo-search-safety",
      name: "NYC Apollo Search Safety",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      status: "active",
    });

    const searchRes = await fetch(`${srv.url}/api/apollo/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: campaign.id, city: "nyc" }),
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      ok: boolean;
      filteredMinorCount: number;
      candidates: Array<{ apolloPersonId: string }>;
    };
    expect(searchJson.ok).toBe(true);
    expect(searchJson.filteredMinorCount).toBe(1);
    expect(searchJson.candidates.map((c) => c.apolloPersonId)).toEqual(["ap-eligible-1"]);

    // Subsequent enrichment by LinkedIn variant WITHOUT any minor cue in the request body must hit
    // the persisted minor suppression before calling /people/match.
    const followUpEnrichRes = await fetch(`${srv.url}/api/apollo/enrich`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        campaignId: campaign.id,
        linkedinUrl: "https://uk.linkedin.com/in/jayden-hs?trk=1",
      }),
    });
    expect(followUpEnrichRes.status).toBe(403);
    expect(await followUpEnrichRes.json()).toMatchObject({
      ok: false,
      creditsSpent: 0,
      person: null,
      blockedReason: "apollo_minor_suppressed",
    });
    expect(twin.requests.filter((r) => r.path.endsWith("/people/match"))).toHaveLength(0);
  });

  test("bulkEnrichPeople enforces per-item campaign lockdown, billingArmed, and held-credit daily caps", async () => {
    const clock = new SimClock(Date.parse("2026-12-13T16:00:00.000Z"));
    const hashKey = "apollo-bulk-caps-key-32bytes-ok!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      APOLLO_API_KEY: "ap-live-test-key",
      MARKETING_LIVE_BILLING: "1",
    };
    const store = await makeStore("apollo_bulk_caps", clock, hashKey);

    const bulkCalls: Array<Array<Record<string, unknown>>> = [];
    const fetchFn: typeof fetch = (_input, init) => {
      const raw = typeof init?.body === "string" ? init.body : "{}";
      const parsed = JSON.parse(raw) as { details?: Array<Record<string, unknown>> };
      const details = parsed.details ?? [];
      bulkCalls.push(details);
      const matches = details.map((d, idx) => {
        const id = typeof d.id === "string" ? d.id : `m-${idx + 1}`;
        return {
          id,
          first_name: "Adult",
          last_name: `Founder${idx + 1}`,
          name: `Adult Founder${idx + 1}`,
          title: "Co-Founder",
          organization: { name: "Acme Systems", primary_domain: "acmesystems.io" },
          email: `founder.${id}@acmesystems.io`,
          email_status: "verified",
          city: "New York",
        };
      });
      return Promise.resolve(
        new Response(JSON.stringify({ matches }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };

    const apollo = createApolloEnrichmentAdapter({
      store,
      clock,
      fetchFn,
      env,
      dailyCreditCap: 3,
      monthlyCreditCap: 10,
    });

    const campaignActive = await store.createCampaign({
      slug: "bulk-active",
      name: "Bulk Active",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      riskDial: "conservative",
      status: "active",
    });
    const campaignLockdown = await store.createCampaign({
      slug: "bulk-lockdown",
      name: "Bulk Lockdown",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      riskDial: "lockdown",
      status: "active",
    });
    const campaignUnarmed = await store.createCampaign({
      slug: "bulk-unarmed",
      name: "Bulk Unarmed",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: false,
      riskDial: "conservative",
      status: "active",
    });

    // Hold 1 in-flight credit against dailyCreditCap=3 so at most 2 additional paid matches may execute.
    const inFlightHold = await store.holdApolloCredit({
      campaignId: campaignActive.id,
      operation: "people_match",
      lookupKey: "apollo:match:live:inflight-hold",
      costCents: 5,
      dailyCreditCap: 3,
      monthlyCreditCap: 10,
    });
    expect(inFlightHold.kind).toBe("held");

    // Batch 1 (3 items <= dailyCreditCap=3): lockdown-1 and unarmed-1 must fail closed with 0 credits.
    const bulk1 = await apollo.bulkEnrichPeople([
      { campaignId: campaignActive.id, apolloPersonId: "active-1" },
      { campaignId: campaignLockdown.id, apolloPersonId: "lockdown-1" },
      { campaignId: campaignUnarmed.id, apolloPersonId: "unarmed-1" },
    ]);

    expect(bulk1.totalCreditsSpent).toBe(1);
    expect(bulk1.blockedCount).toBe(2);
    expect(bulk1.results[0]).toMatchObject({
      ok: true,
      creditsSpent: 1,
      person: { workEmail: "founder.active-1@acmesystems.io" },
    });
    expect(bulk1.results[1]).toMatchObject({
      ok: false,
      creditsSpent: 0,
      person: null,
      blockedReason: "campaign_lockdown",
    });
    expect(bulk1.results[2]).toMatchObject({
      ok: false,
      creditsSpent: 0,
      person: null,
      blockedReason: "apollo_billing_not_armed",
    });

    // Batch 2: 1 settled + 1 held = 2 used out of dailyCreditCap=3, so active-2 succeeds and active-3 hits daily cap.
    const bulk2 = await apollo.bulkEnrichPeople([
      { campaignId: campaignActive.id, apolloPersonId: "active-2" },
      { campaignId: campaignActive.id, apolloPersonId: "active-3" },
    ]);
    expect(bulk2.totalCreditsSpent).toBe(1);
    expect(bulk2.blockedCount).toBe(1);
    expect(bulk2.results[0]).toMatchObject({
      ok: true,
      creditsSpent: 1,
      person: { workEmail: "founder.active-2@acmesystems.io" },
    });
    expect(bulk2.results[1]).toMatchObject({
      ok: false,
      creditsSpent: 0,
      person: null,
      blockedReason: "apollo_daily_credit_cap_exceeded",
    });
    expect(bulkCalls.flat().map((d) => d.id)).toEqual(["active-1", "active-2"]);

    const usageAfter = await apollo.getCreditUsage();
    expect(usageAfter.creditsUsedToday).toBe(2);
    expect(usageAfter.creditsHeld).toBe(1);
  });

  test("targeted SQL email lookup avoids listHumans pagination, bulk releases definitive 4xx holds while retaining LT-MKT-11 uncertain holds, primaryHash bridge fence runs alongside email, and youth-org adult founders avoid false minor lockouts", async () => {
    const clock = new SimClock(Date.parse("2026-12-13T17:00:00.000Z"));
    const hashKey = "apollo-review-fixes-key-32bytes!!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      APOLLO_API_KEY: "ap-live-test-key",
      MARKETING_LIVE_BILLING: "1",
    };
    const store = await makeStore("apollo_review_fixes", clock, hashKey);

    const campaign = await store.createCampaign({
      slug: "nyc-apollo-review-fixes",
      name: "NYC Apollo Review Fixes",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      riskDial: "conservative",
      status: "active",
    });

    // (1) Targeted email lookup: seed stopped SMS-keyed HumanPartner and assert 0 listHumans calls on PgMarketingStore
    await store.upsertHuman({
      handleOrEmailHmac: mustHash("phone", "+12125550901", env),
      displayLabel: "Targeted SQL Stopped Partner",
      contactEmail: "targeted.stopped@helios.io.",
      channel: "sms_opted_in",
      role: "vip",
      city: "nyc",
      stopped: true,
    });

    const fencedPersonHash = mustHash("handle", "ap-fenced-by-id", env);
    const baseBridge = new MockNetworkCoreBridge({ clock, env });
    const bridge: NetworkCoreBridge = {
      checkContactFence: (query) => {
        if (query.handleHash === fencedPersonHash || query.contactHash === fencedPersonHash) {
          return Promise.resolve({
            allowed: false,
            globallyStopped: true,
            knownMinor: false,
            banned: false,
            recycledHold: false,
            reason: "platform_person_hash_fenced",
            source: "platform_pg",
          });
        }
        return Promise.resolve({
          allowed: true,
          globallyStopped: false,
          knownMinor: false,
          banned: false,
          recycledHold: false,
          source: "platform_pg",
        });
      },
      getDemandAndPressure: () => baseBridge.getDemandAndPressure(),
      getSupplyDemandK5: () => baseBridge.getSupplyDemandK5(),
      shouldThrottleIntake: () => baseBridge.shouldThrottleIntake(),
      getVenueClosureSignals: () => baseBridge.getVenueClosureSignals(),
      recordOperationalCost: () => baseBridge.recordOperationalCost(),
      recordCostLedgerEntry: () => baseBridge.recordCostLedgerEntry(),
      ping: () => baseBridge.ping(),
    };

    let bulkHttpStatus = 422;
    const fetchFn: typeof fetch = (inputUrl, init) => {
      const urlStr = typeof inputUrl === "string" ? inputUrl : inputUrl instanceof URL ? inputUrl.href : inputUrl.url;
      if (urlStr.includes("/mixed_people/api_search")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              people: [
                {
                  id: "ap-adult-youth-founder",
                  first_name: "Claire",
                  last_name: "Monroe",
                  title: "Co-Founder & CEO",
                  organization: { name: "High School STEM Foundation", primary_domain: "hsstem.org" },
                  linkedin_url: "https://www.linkedin.com/in/adult-stem-founder",
                  has_email: true,
                },
                {
                  id: "ap-org-only-school",
                  first_name: "Taylor",
                  last_name: "Kim",
                  title: "Robotics Club Lead",
                  organization: { name: "Brooklyn Technical High School", primary_domain: "bths.edu" },
                  linkedin_url: "https://www.linkedin.com/in/bths-club-lead",
                  has_email: true,
                },
                {
                  id: "ap-explicit-minor",
                  first_name: "Noah",
                  last_name: "Rivera",
                  title: "High school sophomore",
                  organization: { name: "Brooklyn Technical High School", primary_domain: "bths.edu" },
                  linkedin_url: "https://www.linkedin.com/in/bths-sophomore",
                  has_email: true,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (urlStr.includes("/people/match")) {
        const raw = typeof init?.body === "string" ? init.body : "{}";
        const parsed = JSON.parse(raw) as { id?: string };
        return Promise.resolve(
          new Response(
            JSON.stringify({
              person: {
                id: parsed.id ?? "ap-fenced-by-id",
                first_name: "Jordan",
                last_name: "Blake",
                name: "Jordan Blake",
                title: "Co-Founder",
                organization: { name: "Relay Labs", primary_domain: "relaylabs.io" },
                email: "jordan@relaylabs.io",
                email_status: "verified",
                city: "New York",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (urlStr.includes("/people/bulk_match")) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: `http_${bulkHttpStatus}` }), {
            status: bulkHttpStatus,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    };

    const apollo = createApolloEnrichmentAdapter({
      store,
      bridge,
      clock,
      fetchFn,
      env,
      dailyCreditCap: 5,
      monthlyCreditCap: 10,
    });

    const listHumansSpy = vi.spyOn(store, "listHumans");
    const targetedRes = await apollo.enrichPerson({
      campaignId: campaign.id,
      email: "targeted.stopped@helios.io",
    });
    expect(targetedRes.ok).toBe(false);
    expect(targetedRes.blockedReason).toBe("apollo_contact_suppressed");
    if (store.getSql()) {
      expect(listHumansSpy).toHaveBeenCalledTimes(0);
    }

    // (3) Bridge fence keyed on apolloPersonId handleHash must still block post-enrich when a verified email is returned
    const primaryFenceRes = await apollo.enrichPerson({
      campaignId: campaign.id,
      apolloPersonId: "ap-fenced-by-id",
    });
    expect(primaryFenceRes.ok).toBe(false);
    expect(primaryFenceRes.blockedReason).toBe("platform_person_hash_fenced");

    // (4) Search minor cue precision: adult founder at youth-serving org stays eligible & unsuppressed;
    //     org-only school cue filters search without permanent minor lockout; personal minor cue persists minor lockout.
    const searchRes = await apollo.searchPeople({ campaignId: campaign.id, city: "nyc" });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.candidates.map((c) => c.apolloPersonId)).toEqual(["ap-adult-youth-founder"]);
    expect(searchRes.filteredMinorCount).toBe(2);
    expect(
      await store.isContactSuppressed(mustHash("handle", "linkedin:adult-stem-founder", env)),
    ).toBeNull();
    expect(
      await store.isContactSuppressed(mustHash("handle", "linkedin:bths-club-lead", env)),
    ).toBeNull();
    expect(
      await store.isContactSuppressed(mustHash("handle", "linkedin:bths-sophomore", env)),
    ).toMatchObject({ isMinor: true });

    // (2a) Definitive pre-charge 422 on /people/bulk_match releases per-item holds (0 leaked creditsHeld)
    bulkHttpStatus = 422;
    const rejectedBulk = await apollo.bulkEnrichPeople([
      { campaignId: campaign.id, apolloPersonId: "bulk-422-a" },
      { campaignId: campaign.id, apolloPersonId: "bulk-422-b" },
    ]);
    expect(rejectedBulk.blockedCount).toBe(2);
    expect((await apollo.getCreditUsage()).creditsHeld).toBe(0);

    // (2b) Uncertain 503 receipt on /people/bulk_match deliberately preserves holds per LT-MKT-11
    bulkHttpStatus = 503;
    const uncertainBulk = await apollo.bulkEnrichPeople([
      { campaignId: campaign.id, apolloPersonId: "bulk-503-a" },
      { campaignId: campaign.id, apolloPersonId: "bulk-503-b" },
    ]);
    expect(uncertainBulk.blockedCount).toBe(2);
    expect(uncertainBulk.results[0]?.blockedReason).toBe("apollo:bulk_match:credit_pending_http_503");
    expect((await apollo.getCreditUsage()).creditsHeld).toBe(2);

    // Retry of the same unverified item is deduped via apollo_enrichment_pending
    const retryUncertain = await apollo.enrichPerson({
      campaignId: campaign.id,
      apolloPersonId: "bulk-503-a",
    });
    expect(retryUncertain.ok).toBe(false);
    expect(retryUncertain.blockedReason).toBe("apollo_enrichment_pending");
  });
});
