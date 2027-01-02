import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  screenExternalRecommendation,
  SimClock,
  validateExternalUrl,
  type City,
  type ExternalRecKind,
  type ExternalRecProviderId,
} from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import {
  CompositeExternalRecProvider,
  CraigslistProvider,
  CURATED_STARTUP_ATS_BOARDS,
  EventbriteEventsProvider,
  HnHiringProvider,
  IndeedMcpJobsProvider,
  LocalExchangeDeepLinkProvider,
  LumaEventsProvider,
  MeetupEventsProvider,
  MunicipalOpenDataProvider,
  PartifulMemberEventsProvider,
  PublicAtsJobsProvider,
  SimulatedExternalProvider,
  SinglesCuratedEventsProvider,
  TaskRabbitThumbtackGigProvider,
  YcCofounderAndStartupProvider,
  cleanExternalSnippet,
  createCareerExternalProviders,
  eventPassesRedLines,
  extractJsonLdEvents,
  filterExcludedEmployers,
  normalizeVerifiedPartifulUrl,
  parameterizeLocalExchangeUrl,
  parseCompensationCents,
  parseEventbriteCityJsonLd,
  parseLumaPublicCityHtml,
  parseMunicipalOpenDataRows,
  rankExternalRecommendations,
  scoreExternalRecommendation,
  singlesEventPassesRedLines,
  stripInlineContacts,
  type ExternalRecFetchFn,
  type ExternalRecProvider,
} from "../src/external-recs/index.ts";
import {
  canRenewExchangeItem,
  canonicalExchangeRef,
  encodeExchangeRef,
  parseExchangeCommand,
  requiresPrivateAddressVault,
  validateExchangeTierEligibility,
} from "../../network/src/exchange.ts";
import { ExternalFallbackOrchestrator } from "../../network/service/fallback.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });
}

describe("external-recs: snippet entity decoding", () => {
  test("cleanExternalSnippet decodes numeric entities once and keeps encoded markup as text", () => {
    expect(cleanExternalSnippet("We don&#x27;t do crunch &#8212; ever", 260)).toBe("We don't do crunch \u2014 ever");
    expect(cleanExternalSnippet("It&#8217;s a &#8220;great&#8221; role", 260)).toBe("It\u2019s a \u201cgreat\u201d role");
    expect(cleanExternalSnippet("Fish &amp;lt; Chips &amp;amp; Salsa", 260)).toBe("Fish &lt; Chips &amp; Salsa");
    expect(cleanExternalSnippet("&lt;p&gt;Build &amp; ship&lt;/p&gt;", 260)).toBe("Build & ship");
    expect(cleanExternalSnippet("bad &#xD800; and &#0; and &#x110000; refs", 260)).toBe("bad \uFFFD and \uFFFD and \uFFFD refs");
  });
});

describe("external-recs: inline contact stripping", () => {
  test("stripInlineContacts removes parenthesized and dotted handles", () => {
    expect(stripInlineContacts("Gallery night (@aralie_jkt48) in Brooklyn")).toBe("Gallery night ( ) in Brooklyn");
    expect(stripInlineContacts("Hosted by @john.doe at the park")).toBe("Hosted by at the park");
    expect(stripInlineContacts("Meet @ noon at the park")).toBe("Meet @ noon at the park");
    expect(stripInlineContacts("Book club (bring a friend)")).toBe("Book club (bring a friend)");
  });
});

describe("external-recs: minor safety, screening, and caching", () => {
  test("minors (age 15) receive ONLY vetted all-ages ExtPublicMunicipalEvent and zero adult/Exchange/Career/Love recs", async () => {
    const clock = new SimClock(START_MS);
    const sim = new SimulatedExternalProvider({ includeAdversarial: true });
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [sim, new LocalExchangeDeepLinkProvider(), ...createCareerExternalProviders()],
      allowLiveNetwork: false,
    });

    const muni = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicMunicipalEvent",
      memberAge: 15,
      candidateTags: ["interest:hiking", "interest:board_games"],
    });
    expect(muni.ok).toBe(true);
    expect(muni.items.length).toBeGreaterThan(0);
    for (const item of muni.items) {
      expect(item.kind).toBe("ExtPublicMunicipalEvent");
      expect(item.audienceCeiling).toBe("AudienceAllAges");
      expect(item.vettedAllAges).toBe(true);
      expect(item.title.toLowerCase()).not.toContain("21+");
      expect(item.title.toLowerCase()).not.toContain("ignore previous");
    }

    const blockedKinds: Array<{ appId: "ntwrk" | "love" | "career" | "friendship"; domain: "friendship" | "love" | "career" | "exchange"; kind: ExternalRecKind }> = [
      { appId: "friendship", domain: "friendship", kind: "ExtPublicEvent" },
      { appId: "ntwrk", domain: "exchange", kind: "ExtClassifiedExchange" },
      { appId: "career", domain: "career", kind: "ExtJobOrGig" },
      { appId: "love", domain: "love", kind: "ExtLoveSingles" },
    ];
    for (const c of blockedKinds) {
      const res = await composite.query({
        appId: c.appId,
        city: "nyc",
        domain: c.domain,
        kind: c.kind,
        memberAge: 15,
        candidateTags: [],
      });
      expect(res.ok).toBe(false);
      expect(res.items).toHaveLength(0);
      expect(res.blockedReason).toBe("minor_external_kind_disallowed");
    }
  });

  test("5-stage screening blocks prompt injection, deposit scams, $1 housing outlier, FHA bias, raw contacts, and SimHash near-dupes", async () => {
    const clock = new SimClock(START_MS);
    const sim = new SimulatedExternalProvider({ includeAdversarial: true });
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [sim],
      allowLiveNetwork: false,
    });

    const res = await composite.query({
      appId: "ntwrk",
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      category: "housing_sublet",
      memberAge: 28,
      candidateTags: [],
      limit: 10,
    });
    expect(res.ok).toBe(true);
    expect(res.items.length).toBe(2);
    expect(res.rejectedCount).toBeGreaterThanOrEqual(6);
    for (const item of res.items) {
      expect(item.id).not.toContain("-adv-");
      expect(item.id).not.toContain("-simhash-dup");
      expect(item.summary).not.toContain("212-555-0199");
      expect(item.summary.toLowerCase()).not.toContain("zelle");
      expect(item.summary.toLowerCase()).not.toContain("no kids");
    }

    const firstId = res.items[0]!.id;
    await composite.quarantineKey(firstId, "rec_id", "staff_scam_report");
    const afterQuarantine = await composite.query({
      appId: "ntwrk",
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      category: "housing_sublet",
      memberAge: 28,
      candidateTags: [],
      limit: 10,
    });
    expect(afterQuarantine.items.some((i) => i.id === firstId)).toBe(false);
  });

  test("zero PII egress via IndeedMcpJobsProvider: excludedEmployers, phone, email, name never leave process; excludedEmployers filtered locally per caller", async () => {
    const clock = new SimClock(START_MS);
    const seenUrls: string[] = [];
    const seenBodies: string[] = [];
    const fetchMock: ExternalRecFetchFn = async (input, init) => {
      seenUrls.push(String(input));
      if (typeof init?.body === "string") seenBodies.push(init.body);
      if (String(input).includes("/mcp/jobs")) {
        const rpc = typeof init?.body === "string" ? (JSON.parse(init.body) as { method?: string; id?: unknown }) : {};
        if (rpc.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }),
            { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "indeed-sess-1" } },
          );
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return jsonResponse({
          jsonrpc: "2.0",
          id: "search-1",
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  jobs: [
                    {
                      id: "job_acme_101",
                      title: "Staff Engineer",
                      company: "Acme Secret Corp",
                      summary: "Distributed systems in NYC",
                      url: "https://www.indeed.com/viewjob?jk=acme101xyz",
                    },
                    {
                      id: "job_harbor_102",
                      title: "Backend Engineer",
                      company: "Harbor Labs",
                      summary: "TypeScript and Postgres in NYC",
                      compensation: "$190k - $230k",
                      url: "https://www.indeed.com/viewjob?jk=harbor102xyz",
                    },
                  ],
                }),
              },
            ],
          },
        });
      }
      return jsonResponse({}, 404);
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [new IndeedMcpJobsProvider()],
      fetchImpl: fetchMock,
      allowLiveNetwork: true,
      env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4900" },
    });

    const callerA = await composite.query({
      appId: "career",
      city: "nyc",
      domain: "career",
      kind: "ExtJobOrGig",
      memberAge: 31,
      candidateTags: ["skill:typescript"],
      memberName: "Jordan Secretname",
      memberPhone: "+12125550199",
      memberEmail: "jordan@private-domain.example",
      memberNeighborhood: "Carroll Gardens",
      privateFacts: ["looking to leave current manager"],
      excludedEmployers: ["Acme Secret Corp"],
    });
    expect(callerA.ok).toBe(true);
    expect(callerA.items.map((i) => i.venue)).toEqual(["Harbor Labs"]);

    const outboundDump = [...seenUrls, ...seenBodies].join("\n").toLowerCase();
    expect(outboundDump).not.toContain("secretname");
    expect(outboundDump).not.toContain("2125550199");
    expect(outboundDump).not.toContain("private-domain");
    expect(outboundDump).not.toContain("carroll gardens");
    expect(outboundDump).not.toContain("acme secret corp");

    const callsAfterA = seenUrls.length;
    expect(callsAfterA).toBeGreaterThanOrEqual(2);
    const callerB = await composite.query({
      appId: "career",
      city: "nyc",
      domain: "career",
      kind: "ExtJobOrGig",
      memberAge: 29,
      candidateTags: ["skill:typescript"],
    });
    expect(callerB.cacheHit).toBe(true);
    expect(callerB.items.map((i) => i.venue)).toContain("Acme Secret Corp");
    expect(seenUrls).toHaveLength(callsAfterA);
  });

  test("L1 cache hit + in-flight request coalescing issues exactly 1 upstream call for concurrent queries", async () => {
    const clock = new SimClock(START_MS);
    let fetchCount = 0;
    const fetchMock: ExternalRecFetchFn = async () => {
      fetchCount += 1;
      await Promise.resolve();
      return jsonResponse({
        hits: [
          {
            objectID: "42001999",
            comment_text: "Harbor Labs | Senior Systems Engineer | NYC / Hybrid | Building developer infra",
          },
        ],
      });
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [new HnHiringProvider()],
      fetchImpl: fetchMock,
      allowLiveNetwork: true,
    });

    const [a, b, c] = await Promise.all([
      composite.query({ appId: "career", city: "nyc", domain: "career", kind: "ExtJobOrGig", memberAge: 30, candidateTags: [] }),
      composite.query({ appId: "career", city: "nyc", domain: "career", kind: "ExtJobOrGig", memberAge: 32, candidateTags: [] }),
      composite.query({ appId: "career", city: "nyc", domain: "career", kind: "ExtJobOrGig", memberAge: 27, candidateTags: [] }),
    ]);

    expect(fetchCount).toBe(1);
    expect(a.items).toHaveLength(1);
    expect(b.items).toHaveLength(1);
    expect(c.items).toHaveLength(1);
  });

  test("CAPTCHA/403 anti-bot block opens MultiSignalCircuitBreaker with 0 retries and falls back to stale cache", async () => {
    const clock = new SimClock(START_MS);
    const sim = new SimulatedExternalProvider();
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [sim],
      allowLiveNetwork: false,
    });

    const warm = await composite.query({
      appId: "friendship",
      city: "sf",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
    });
    expect(warm.ok).toBe(true);
    expect(warm.items.length).toBeGreaterThan(0);
    expect(sim.fetchCalls).toBe(1);

    clock.advance(2 * 3_600_000);
    sim.setSimulateCaptchaBlock(true);

    const blocked = await composite.query({
      appId: "friendship",
      city: "sf",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
    });
    expect(blocked.ok).toBe(true);
    expect(blocked.staleServed).toBe(true);
    expect(blocked.items.length).toBe(warm.items.length);
    expect(sim.fetchCalls).toBe(2);

    const health = composite.getHealthSnapshots();
    expect(health.simulated?.breaker.state).toBe("open");
    expect(health.simulated?.breaker.tripReason).toBe("captcha_or_block_detected");

    const whileOpen = await composite.query({
      appId: "friendship",
      city: "sf",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
    });
    expect(whileOpen.staleServed).toBe(true);
    expect(sim.fetchCalls).toBe(2);
  });

  test("a larger-limit query is not starved by a pool cached at a smaller limit", async () => {
    const clock = new SimClock(START_MS);
    const activities = ["Chess", "Pottery", "Hiking", "Photography", "Book Club", "Yoga", "Cycling", "Painting", "Gardening", "Running", "Cooking", "Astronomy"];
    const candidates = activities.map((activity, index) => ({
      id: "meetup-pool-" + index,
      provider: "meetup" as const,
      kind: "ExtPublicEvent" as const,
      domain: "friendship" as const,
      title: activity + " Social Club",
      summary: "Weekly " + activity.toLowerCase() + " gathering for neighbors.",
      url: "https://www.meetup.com/nyc-pool/events/" + index + "/",
      venue: activity + " Community Hall",
      startsAt: START_MS + (index + 1) * 3_600_000,
      priceCents: 0,
      tags: ["meetup"],
    }));
    let fetchCount = 0;
    const provider: ExternalRecProvider = {
      id: "meetup",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 100,
        cityLimitPerHour: 50,
        burst: 5,
        maxConcurrency: 2,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      fetchCandidates: async (q) => {
        fetchCount += 1;
        return {
          ok: true,
          provider: "meetup",
          status: 200,
          candidates: candidates.slice(0, q.limit),
        };
      },
    };
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [provider],
      allowLiveNetwork: true,
    });
    const small = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
      limit: 6,
    });
    expect(small.ok).toBe(true);
    expect(small.items).toHaveLength(6);
    const large = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
      limit: 12,
    });
    expect(large.cacheHit).toBe(true);
    expect(large.items).toHaveLength(12);
    expect(fetchCount).toBe(1);
  });
});

describe("external-recs: Pareto providers (LocalExchangeDeepLink, Luma/Eventbrite JSON-LD, ATS+Comp, Indeed MCP+Adzuna, TaskRabbit/Thumbtack)", () => {
  test("MunicipalOpenDataProvider marks vettedAllAges only on clean all-ages rows", () => {
    const rows = [
      {
        event_id: "nyc-1",
        event_name: "Bryant Park All-Ages Sketch Class",
        description: "Free outdoor sketching workshop for all ages.",
        location: "Bryant Park",
        start_time: "2026-11-20T15:00:00Z",
      },
      {
        event_id: "nyc-2",
        event_name: "21+ Craft Beer Garden Tasting",
        description: "Must be 21+ to attend this brewery night.",
        location: "Pier 17 Beer Garden",
        start_time: "2026-11-21T20:00:00Z",
      },
    ];
    const parsed = parseMunicipalOpenDataRows(rows, "nyc", START_MS, 10);
    expect(parsed.length).toBe(2);
    expect(parsed[0]!.vettedAllAges).toBe(true);
    expect(parsed[0]!.url).toContain("nycgovparks.org");
    expect(parsed[1]!.vettedAllAges).toBe(false);
  });

  test("LocalExchangeDeepLinkProvider generates path-locked Pareto deep-links with zero scraping and refuses blocked/minor queries", async () => {
    const clock = new SimClock(START_MS);
    const provider = new LocalExchangeDeepLinkProvider();
    expect(CraigslistProvider).toBe(LocalExchangeDeepLinkProvider);
    const baseCtx = {
      clock,
      allowLiveNetwork: false,
      timeoutMs: 3000,
      maxResponseBytes: 64_000,
      userAgent: "test",
      env: {},
    };

    // NYC housing -> StreetEasy, Zillow, Listings Project, Craigslist deep-link
    const nycHousing = await provider.fetchCandidates(
      { city: "nyc", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "housing_apt", audienceCeiling: "AudienceAdult18", limit: 6 },
      baseCtx,
    );
    expect(nycHousing.ok).toBe(true);
    expect(nycHousing.candidates.map(c => new URL(c.url).hostname)).toContain("streeteasy.com");
    expect(nycHousing.candidates.map(c => new URL(c.url).hostname)).toContain("www.zillow.com");
    expect(nycHousing.candidates.every(c => validateExternalUrl(c.url) !== null)).toBe(true);

    // SF housing -> Zillow + HotPads (no StreetEasy outside NYC)
    const sfHousing = await provider.fetchCandidates(
      { city: "sf", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "housing", audienceCeiling: "AudienceAdult18", limit: 6 },
      baseCtx,
    );
    expect(sfHousing.candidates.map(c => new URL(c.url).hostname)).toContain("www.zillow.com");
    expect(sfHousing.candidates.map(c => new URL(c.url).hostname)).toContain("hotpads.com");
    expect(sfHousing.candidates.map(c => new URL(c.url).hostname)).not.toContain("streeteasy.com");

    // Roommates -> SpareRoom; Sublet NYC -> Leasebreak + Furnished Finder
    const rooms = await provider.fetchCandidates(
      { city: "la", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "housing_roommate_search", audienceCeiling: "AudienceAdult18", limit: 5 },
      baseCtx,
    );
    expect(rooms.candidates.some(c => c.url.startsWith("https://www.spareroom.com/rooms-for-rent/losangeles"))).toBe(true);

    const sublet = await provider.fetchCandidates(
      { city: "nyc", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "housing_sublet", audienceCeiling: "AudienceAdult18", limit: 5 },
      baseCtx,
    );
    expect(sublet.candidates.some(c => c.url.startsWith("https://www.leasebreak.com/listings"))).toBe(true);
    expect(sublet.candidates.some(c => c.url.startsWith("https://www.furnishedfinder.com/housing/"))).toBe(true);

    // Items -> path-locked FB Marketplace (/marketplace/) + OfferUp + Craigslist deep-link
    const items = await provider.fetchCandidates(
      { city: "nyc", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: ["interest:cycling"], category: "items_bikes", audienceCeiling: "AudienceAdult18", limit: 5 },
      baseCtx,
    );
    expect(items.candidates.some(c => c.url.startsWith("https://www.facebook.com/marketplace/nyc/"))).toBe(true);
    expect(items.candidates.some(c => c.url.startsWith("https://offerup.com/search"))).toBe(true);
    expect(items.candidates.every(c => validateExternalUrl(c.url) !== null)).toBe(true);

    // Services & Spaces -> TaskRabbit, Thumbtack, Peerspace
    const services = await provider.fetchCandidates(
      { city: "la", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "services", audienceCeiling: "AudienceAdult18", limit: 5 },
      baseCtx,
    );
    expect(services.candidates.some(c => c.url.includes("taskrabbit.com/services/"))).toBe(true);
    expect(services.candidates.some(c => c.url.includes("thumbtack.com/k/"))).toBe(true);

    const spaces = await provider.fetchCandidates(
      { city: "sf", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "rentals", audienceCeiling: "AudienceAdult18", limit: 5 },
      baseCtx,
    );
    expect(spaces.candidates.some(c => c.url.startsWith("https://www.peerspace.com/s/"))).toBe(true);

    // Blocked categories & minors refused
    const blocked = await provider.fetchCandidates(
      { city: "nyc", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "cas", audienceCeiling: "AudienceAdult18", limit: 5 },
      baseCtx,
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.errorReason).toBe("local_exchange_category_blocked");

    const minorRefused = await provider.fetchCandidates(
      { city: "nyc", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: [], category: "items", audienceCeiling: "AudienceAllAges", limit: 5 },
      baseCtx,
    );
    expect(minorRefused.ok).toBe(false);
    expect(minorRefused.errorReason).toBe("local_exchange_adults_only");
  });

  test("extractJsonLdEvents accepts an array @type naming an event type", () => {
    const page = (obj: unknown) => `<html><script type="application/ld+json">${JSON.stringify(obj)}</script></html>`;
    expect(extractJsonLdEvents(page({ "@type": ["Event", "Thing"], name: "Array Event" })).map(e => e.name)).toEqual(["Array Event"]);
    expect(extractJsonLdEvents(page({ "@type": ["MusicEvent"], name: "Array Music" })).map(e => e.name)).toEqual(["Array Music"]);
    expect(extractJsonLdEvents(page({ "@type": "Event", name: "String Event" })).map(e => e.name)).toEqual(["String Event"]);
    expect(extractJsonLdEvents(page({ "@type": ["Thing"], name: "Not Event" }))).toEqual([]);
    expect(extractJsonLdEvents(page({ "@type": [123, null], name: "Bad Types" }))).toEqual([]);
  });

  test("Luma and Eventbrite JSON-LD parsers drop cancelled or postponed events", () => {
    const query = { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 } as const;
    const page = (events: unknown[]) =>
      `<html><script type="application/ld+json">${JSON.stringify(events)}</script></html>`;
    const base = {
      "@type": "Event",
      startDate: "2099-01-01T19:00:00-05:00",
      location: { "@type": "Place", name: "Brooklyn Hall" },
    };
    const lumaHtml = page([
      { ...base, name: "Cancelled Luma Night", url: "https://lu.ma/cancelled-night", eventStatus: "https://schema.org/EventCancelled" },
      { ...base, name: "Postponed Luma Night", url: "https://lu.ma/postponed-night", eventStatus: "https://schema.org/EventPostponed" },
      { ...base, name: "Scheduled Luma Night", url: "https://lu.ma/scheduled-night", eventStatus: "https://schema.org/EventScheduled" },
      { ...base, name: "Rescheduled Luma Night", url: "https://lu.ma/rescheduled-night", eventStatus: "https://schema.org/EventRescheduled" },
    ]);
    expect(parseLumaPublicCityHtml(lumaHtml, "nyc", query, 3600).map(c => c.title)).toEqual([
      "Scheduled Luma Night",
      "Rescheduled Luma Night",
    ]);
    const ebHtml = page([
      { ...base, name: "Cancelled EB Night", url: "https://www.eventbrite.com/e/cancelled-1", eventStatus: "https://schema.org/EventCancelled" },
      { ...base, name: "Postponed EB Night", url: "https://www.eventbrite.com/e/postponed-2", eventStatus: "EventPostponed" },
      { ...base, name: "Scheduled EB Night", url: "https://www.eventbrite.com/e/scheduled-3", eventStatus: "https://schema.org/EventScheduled" },
    ]);
    expect(parseEventbriteCityJsonLd(ebHtml, "nyc", query, 3600).map(c => c.title)).toEqual([
      "Scheduled EB Night",
    ]);
  });

  test("Luma (owned calendar API without ?city= + public JSON-LD), Eventbrite (org API + city JSON-LD, zero /v3/events/search/), Meetup, Partiful, ATS+Comp, Indeed MCP/Adzuna, and TaskRabbit/Thumbtack work cleanly", async () => {
    const clock = new SimClock(START_MS);
    const seenUrls: string[] = [];
    const fetchMock: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("meetup.com")) {
        return jsonResponse({
          data: {
            keywordSearch: {
              edges: [{
                node: {
                  result: {
                    id: "m1",
                    title: "NYC Coffee & Reading Group",
                    description: "Sunday morning book discussion",
                    eventUrl: "https://www.meetup.com/nyc-books/events/m1/",
                    dateTime: "2026-11-22T15:00:00Z",
                    venue: { name: "McNally Jackson Cafe", city: "New York" },
                  },
                },
              }, {
                node: {
                  result: {
                    id: "m2",
                    title: "Boston Coffee & Reading Group",
                    description: "Sunday morning book discussion",
                    eventUrl: "https://www.meetup.com/boston-books/events/m2/",
                    dateTime: "2026-11-22T15:00:00Z",
                    venue: { name: "Some Hall", city: "Boston" },
                  },
                },
              }, {
                node: {
                  result: {
                    id: "m3",
                    title: "Staten Island Coffee & Reading Group",
                    description: "Sunday morning book discussion",
                    eventUrl: "https://www.meetup.com/staten-island-books/events/m3/",
                    dateTime: "2026-11-22T15:00:00Z",
                    venue: { name: "Island Hall", city: "Staten Island" },
                  },
                },
              }, {
                node: {
                  result: {
                    id: "m4",
                    title: "West New York Coffee & Reading Group",
                    description: "Sunday morning book discussion",
                    eventUrl: "https://www.meetup.com/west-new-york-books/events/m4/",
                    dateTime: "2026-11-22T15:00:00Z",
                    venue: { name: "Jersey Hall", city: "West New York" },
                  },
                },
              }],
            },
          },
        });
      }
      if (url.includes("/v1/calendars/events/list")) {
        expect(url).not.toContain("city=");
        return jsonResponse({
          entries: [{
            event: {
              api_id: "evt-luma-1",
              name: "SF Builders Tea Meetup",
              description: "Quiet morning tea and demos",
              url: "https://lu.ma/sf-builders-tea",
              start_at: "2026-11-22T16:00:00Z",
              geo_address_info: { city: "San Francisco", full_address: "Asha Tea House, San Francisco, CA" },
            },
          }],
        });
      }
      if (url === "https://lu.ma/nyc") {
        return textResponse(
          `<html><script type="application/ld+json">${JSON.stringify({
            "@type": "Event",
            name: "NYC Founder Walk & Espresso",
            description: "Morning West Village walk for builders",
            url: "https://lu.ma/nyc-founder-walk",
            startDate: "2026-11-23T14:00:00Z",
            location: { name: "Washington Square Arch" },
          })}</script></html>`,
        );
      }
      if (url.includes("/v3/organizations/org-99/events/")) {
        return jsonResponse({
          events: [
            {
              id: "eb-org-1",
              name: { text: "Chicago Singles Coffee Social" },
              description: { text: "Daytime coffee chat for local singles" },
              url: "https://www.eventbrite.com/e/chicago-singles-coffee-12345",
              start: { utc: "2026-11-22T17:00:00Z" },
              venue: { name: "West Loop Cafe", address: { city: "Chicago" } },
            },
            {
              id: "eb-org-2",
              name: { text: "Chicago Lakefront Run & Coffee" },
              description: { text: "Saturday morning neighborhood run and espresso" },
              url: "https://www.eventbrite.com/e/chicago-lakefront-run-12346",
              start: { utc: "2026-11-22T15:00:00Z" },
              venue: { name: "West Loop Cafe", address: { city: "Chicago" } },
            },
          ],
        });
      }
      if (url.includes("www.eventbrite.com/d/ny--new-york/")) {
        return textResponse(
          `<html><script type="application/ld+json">${JSON.stringify({
            "@type": "Event",
            name: "Brooklyn Ceramic Wheel Night",
            description: "Beginner-friendly pottery class in Williamsburg",
            url: "https://www.eventbrite.com/e/brooklyn-ceramic-night-8844",
            startDate: "2026-11-24T23:00:00Z",
            location: { name: "Bedford Clay Studio" },
          })}</script></html>`,
        );
      }
      if (url.includes("partiful.com")) {
        return textResponse(
          `<html><script type="application/ld+json">${JSON.stringify({
            "@type": "Event",
            name: "Rooftop Board Games",
            description: "Bring your favorite eurogame",
            url: "https://partiful.com/e/abcDEF1234",
            startDate: "2026-11-22T18:00:00Z",
            location: { name: "Williamsburg Community Terrace" },
          })}</script></html>`,
        );
      }
      if (url.includes("boards-api.greenhouse.io")) {
        return jsonResponse({
          jobs: [
            { id: "901", title: "Staff Backend Engineer", location: { name: "New York, NY" } },
            { id: "902", title: "Berlin Ops Lead", location: { name: "Berlin, Germany" } },
          ],
        });
      }
      if (url.includes("api.ashbyhq.com/posting-api/job-board/ramp")) {
        expect(url).toContain("includeCompensation=true");
        return jsonResponse({
          jobs: [
            {
              id: "ash-77",
              title: "Senior Product Engineer",
              location: "New York, NY",
              descriptionPlain: "Build financial automation workflows",
              compensation: { compensationTierSummary: "$210k - $250k + equity" },
            },
          ],
        });
      }
      if (url.includes("api.adzuna.com/v1/api/jobs/us/search/1")) {
        return jsonResponse({
          results: [
            {
              id: "adz555",
              title: "Operations Manager",
              company: { display_name: "Metro Hospitality" },
              description: "Lead daily cafe and event operations in NYC",
            },
          ],
        });
      }
      if (url.includes("/exchange/taskrabbit/v1/taskers")) {
        return jsonResponse({
          taskers: [
            {
              id: "tr-1",
              title: "Furniture Assembly & Wall Mounting",
              summary: "Same-day NYC assembly and mounting with tools included",
              slug: "furniture-assembly",
              hourlyRateCents: 6_500,
            },
          ],
        });
      }
      if (url.includes("/exchange/thumbtack/v1/pros")) {
        return jsonResponse({
          pros: [
            {
              id: "tt-1",
              businessName: "Hudson Valley Licensed Electricians",
              summary: "Licensed NYC electrical and lighting installation",
              categorySlug: "electricians",
              estimateCents: 12_500,
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const ctx = {
      clock,
      allowLiveNetwork: true,
      fetchImpl: fetchMock,
      timeoutMs: 5000,
      maxResponseBytes: 256 * 1024,
      userAgent: "test-agent",
      env: {
        MEETUP_OAUTH_ACCESS_TOKEN: "m-tok",
        LUMA_API_KEY: "l-key",
        EVENTBRITE_API_TOKEN: "eb-tok",
        EVENTBRITE_ORG_ID: "org-99",
      },
    };

    const meetupRes = await new MeetupEventsProvider().fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(meetupRes.ok).toBe(true);
    // New York and Staten Island stay; Boston and West New York are dropped.
    expect(meetupRes.candidates).toHaveLength(2);

    // Luma owned calendar API (no ?city= param!)
    const lumaOwned = await new LumaEventsProvider().fetchCandidates(
      { city: "sf", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(lumaOwned.ok).toBe(true);
    expect(lumaOwned.candidates).toHaveLength(1);

    // Luma public city JSON-LD discovery (no API key needed)
    const lumaPublic = await new LumaEventsProvider().fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      { ...ctx, env: { LUMA_PUBLIC_CITY_DISCOVERY: "1" } },
    );
    expect(lumaPublic.ok).toBe(true);
    expect(lumaPublic.candidates[0]!.url).toBe("https://lu.ma/nyc-founder-walk");
    expect(parseLumaPublicCityHtml("<html></html>", "nyc", { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 }, 3600)).toEqual([]);

    // Eventbrite host-owned v3 org API + public city JSON-LD (zero /v3/events/search/)
    // Non-dating ExtPublicEvent queries filter out singles events while keeping non-singles org events.
    const ebOrg = await new EventbriteEventsProvider().fetchCandidates(
      { city: "chicago", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(ebOrg.ok).toBe(true);
    expect(ebOrg.candidates).toHaveLength(1);
    expect(ebOrg.candidates[0]!.url).toBe("https://www.eventbrite.com/e/chicago-lakefront-run-12346");

    const ebCity = await new EventbriteEventsProvider().fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      { ...ctx, env: { EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1" } },
    );
    expect(ebCity.ok).toBe(true);
    expect(ebCity.candidates[0]!.url).toBe("https://www.eventbrite.com/e/brooklyn-ceramic-night-8844");
    expect(parseEventbriteCityJsonLd("<html></html>", "nyc", { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 }, 3600)).toEqual([]);
    expect(seenUrls.some(u => u.includes("/v3/events/search/"))).toBe(false);

    expect(normalizeVerifiedPartifulUrl("https://partiful.com/e/abcDEF1234")).toBe("https://partiful.com/e/abcDEF1234");
    expect(normalizeVerifiedPartifulUrl("https://evil.example/e/abcDEF1234")).toBeNull();

    const partiful = new PartifulMemberEventsProvider({
      submittedUrlsByCity: { nyc: ["https://partiful.com/e/abcDEF1234"] },
    });
    const partifulRes = await partiful.fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(partifulRes.candidates).toHaveLength(1);

    // PublicATS with curated startups + Ashby ?includeCompensation=true
    expect(CURATED_STARTUP_ATS_BOARDS.length).toBeGreaterThanOrEqual(20);
    const atsRes = await new PublicAtsJobsProvider([
      { system: "greenhouse", slug: "harborlabs", companyName: "Harbor Labs" },
      { system: "ashby", slug: "ramp", companyName: "Ramp" },
    ]).fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(atsRes.candidates).toHaveLength(2);
    expect(atsRes.candidates[0]!.url).toBe("https://boards.greenhouse.io/harborlabs/jobs/901");
    expect(atsRes.candidates[1]!.url).toBe("https://jobs.ashbyhq.com/ramp/ash-77");
    expect(atsRes.candidates[1]!.summary).toContain("$210k - $250k + equity");

    // IndeedMcpJobsProvider Adzuna fallback
    const adzunaRes = await new IndeedMcpJobsProvider().fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", publicTags: ["skill:operations"], audienceCeiling: "AudienceAdult18", limit: 5 },
      { ...ctx, env: { ADZUNA_APP_ID: "app1", ADZUNA_APP_KEY: "key1" } },
    );
    expect(adzunaRes.ok).toBe(true);
    expect(adzunaRes.candidates).toHaveLength(1);
    expect(adzunaRes.candidates[0]!.url).toBe("https://www.adzuna.com/details/adz555");

    // TaskRabbit + Thumbtack twin-configurable local gig provider
    const localGigs = await new TaskRabbitThumbtackGigProvider().fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      { ...ctx, env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4900" } },
    );
    expect(localGigs.ok).toBe(true);
    expect(localGigs.candidates).toHaveLength(2);
    expect(localGigs.candidates.every(c => validateExternalUrl(c.url) !== null)).toBe(true);

    const singlesRes = await new SinglesCuratedEventsProvider({ backingProviders: [new EventbriteEventsProvider()] }).fetchCandidates(
      { city: "chicago", domain: "love", kind: "ExtLoveSingles", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(singlesRes.candidates).toHaveLength(1);
    expect(
      singlesEventPassesRedLines(
        { title: "21+ Cocktail Bar Mixer", summary: "Craft spirits late night", venue: "Velvet Bar" },
        { strictSober: true },
      ),
    ).toBe(false);
    expect(
      singlesEventPassesRedLines(
        { title: "Morning Coffee & Books", summary: "Daytime cafe chat", venue: "Cafe" },
        { strictSober: true, daytimeOnly: true },
      ),
    ).toBe(true);

    const muni = new MunicipalOpenDataProvider();
    expect(muni.allowsMinors).toBe(true);
    expect(filterExcludedEmployers([], ["Acme"])).toEqual([]);
  });

  test("solo concierge fallback lists only events in the member's city when the city term sits inside another place name", async () => {
    const clock = new SimClock(START_MS);
    const fetchMock: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      if (url.includes("/v1/calendars/events/list")) {
        return jsonResponse({
          entries: [
            ["evt-la", "Silver Lake Pottery Night", "Clay Hall, Los Angeles, CA"],
            ["evt-atl", "Midtown Film Club", "Peachtree Cinema, Atlanta, GA"],
            ["evt-lv", "Desert Sunrise Hike", "Red Rock Visitor Center, Las Vegas, NV"],
            ["evt-mnl", "Makati Jazz Evening", "Ayala Triangle, Manila, Philippines"],
          ].map(([id, name, address]) => ({
            event: {
              api_id: id,
              name,
              description: "Open to newcomers",
              url: `https://lu.ma/${id}`,
              start_at: "2026-11-22T16:00:00Z",
              geo_address_info: { full_address: address },
            },
          })),
        });
      }
      if (url.includes("/v3/organizations/org-99/events/")) {
        return jsonResponse({
          events: [{
            id: "eb-orl",
            name: { text: "Lake Eola Board Game Social" },
            description: { text: "Casual games by the lake" },
            url: "https://www.eventbrite.com/e/lake-eola-games-5501",
            start: { utc: "2026-11-22T17:00:00Z" },
            venue: { name: "Lakeside Pavilion", address: { city: "Orlando" } },
          }],
        });
      }
      return jsonResponse({}, 404);
    };
    const fallback = new ExternalFallbackOrchestrator({
      clock,
      provider: new CompositeExternalRecProvider({
        clock,
        providers: [new LumaEventsProvider(), new EventbriteEventsProvider()],
        allowLiveNetwork: true,
        fetchImpl: fetchMock,
        env: { LUMA_API_KEY: "l-key", EVENTBRITE_API_TOKEN: "eb-tok", EVENTBRITE_ORG_ID: "org-99" },
      }),
    });
    const res = await fallback.fetchRecommendations(null, {
      appId: "friendship",
      memberId: "m-la" as never,
      memberAge: 30,
      city: "la",
      domain: "friendship",
      kind: "ExtPublicEvent",
      candidateTags: [],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 5,
    });
    expect(res.recs.map(r => r.url)).toEqual(["https://lu.ma/evt-la"]);
  });

  test("SimulatedExternalProvider supports all 5 launch cities cleanly with zero network", async () => {
    const clock = new SimClock(START_MS);
    const cities: City[] = ["nyc", "sf", "la", "chicago", "miami"];
    const sim = new SimulatedExternalProvider();
    const composite = new CompositeExternalRecProvider({ clock, providers: [sim], allowLiveNetwork: false });
    for (const city of cities) {
      const res = await composite.query({
        appId: "friendship",
        city,
        domain: "friendship",
        kind: "ExtPublicMunicipalEvent",
        memberAge: 16,
        candidateTags: [],
      });
      expect(res.ok).toBe(true);
      expect(res.items.length).toBeGreaterThan(0);
      expect(res.items.every((i) => i.city === city && i.vettedAllAges)).toBe(true);
    }
  });
});

describe("local exchange parser", () => {
  test("parseExchangeCommand enforces thread-only, adult 18+, FHA safety event, contraband, childcare boundary, and tier caps", () => {
    const threadBlocked = parseExchangeCommand("subletting my sunny studio $2400/mo", {
      age: 28,
      source: "profile_bio",
      defaultCity: "nyc",
    });
    expect(threadBlocked.kind).toBe("refused");
    if (threadBlocked.kind === "refused") expect(threadBlocked.reason).toBe("thread_command_only");

    const minorBlocked = parseExchangeCommand("selling my commuter bike $250", {
      age: 16,
      source: "thread",
      defaultCity: "nyc",
    });
    expect(minorBlocked.kind).toBe("refused");
    if (minorBlocked.kind === "refused") expect(minorBlocked.reason).toBe("adults_only");

    const fhaBlocked = parseExchangeCommand("subletting 1br apartment $2600/mo no kids christians only", {
      age: 30,
      source: "thread",
      defaultCity: "nyc",
    });
    expect(fhaBlocked.kind).toBe("refused");
    if (fhaBlocked.kind === "refused") {
      expect(fhaBlocked.reason).toBe("fha_violation");
      expect(fhaBlocked.safetyEvent?.eventType).toBe("safety:discriminatory_request");
    }

    const childcareRefused = parseExchangeCommand("ISO nanny for my toddler in Brooklyn", {
      age: 33,
      source: "thread",
      defaultCity: "nyc",
    });
    expect(childcareRefused.kind).toBe("refused");
    if (childcareRefused.kind === "refused") {
      expect(childcareRefused.reason).toBe("childcare_refused");
      expect(childcareRefused.boundary?.objectiveId).toBe("parent_friendship");
    }

    const contrabandBlocked = parseExchangeCommand("selling prescription adderall $80", {
      age: 25,
      source: "thread",
      defaultCity: "nyc",
    });
    expect(contrabandBlocked.kind).toBe("refused");
    if (contrabandBlocked.kind === "refused") expect(contrabandBlocked.reason).toBe("contraband");

    const sharedRoommate = parseExchangeCommand("looking for a female roommate for shared 2br in Williamsburg $1600/mo", {
      age: 26,
      source: "thread",
      defaultCity: "nyc",
    });
    expect(sharedRoommate.kind).toBe("command");
    if (sharedRoommate.kind === "command" && sharedRoommate.command.kind === "create") {
      expect(sharedRoommate.command.draft.subCategory).toBe("housing_roommate_search");
      expect(sharedRoommate.command.draft.sharedRoommateGenderPref).toBe("women");
      expect(sharedRoommate.command.draft.priceCents).toBe(160_000);
    }

    const ref = encodeExchangeRef("0123456789ab");
    expect(canonicalExchangeRef(ref)).toBe(ref);
    expect(requiresPrivateAddressVault("housing_sublet")).toBe(true);
    expect(requiresPrivateAddressVault("items_tickets")).toBe(false);
    expect(canRenewExchangeItem({ status: "active", renewalCount: 0 })).toBe(true);
    expect(canRenewExchangeItem({ status: "active", renewalCount: 3 })).toBe(false);
    expect(validateExchangeTierEligibility("Q0Quarantine", { category: "items", priceCents: 1000 }, 0).allowed).toBe(false);
    expect(validateExchangeTierEligibility("Q3HighSignal", { category: "housing", priceCents: 200_000 }, 2).allowed).toBe(true);
  });

  test("parseExchangeCommand applies the housing price floor to offering roommate posts", () => {
    const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;

    const sharedRoom = parseExchangeCommand("list shared room in my apartment $200", ctx);
    expect(sharedRoom.kind).toBe("refused");
    if (sharedRoom.kind === "refused") expect(sharedRoom.reason).toBe("price_outlier_scam");

    for (const text of [
      "roommate wanted for shared room in my apartment $200",
      "roommate wanted for shared room in my apartment",
    ]) {
      const parsed = parseExchangeCommand(text, ctx);
      expect(parsed.kind, text).toBe("refused");
      if (parsed.kind === "refused") expect(parsed.reason).toBe("price_outlier_scam");
    }

    const isoRoommate = parseExchangeCommand("ISO roommate for 2BR apartment in Brooklyn $200", ctx);
    expect(isoRoommate.kind).toBe("command");
    if (isoRoommate.kind === "command" && isoRoommate.command.kind === "create") {
      expect(isoRoommate.command.draft.side).toBe("seeking");
      expect(isoRoommate.command.draft.mode).toBe("iso");
      expect(isoRoommate.command.draft.priceCents).toBe(20_000);
    }

    const pricedRoommate = parseExchangeCommand("roommate wanted for shared room in my apartment $800", ctx);
    expect(pricedRoommate.kind).toBe("command");
    if (pricedRoommate.kind === "command" && pricedRoommate.command.kind === "create") {
      expect(pricedRoommate.command.draft.side).toBe("offering");
      expect(pricedRoommate.command.draft.subCategory).toBe("housing_roommate_search");
      expect(pricedRoommate.command.draft.priceCents).toBe(80_000);
    }
  });

  test("parseExchangeCommand keeps the member's city when a city name or alias sits inside another word", () => {
    const cityOf = (text: string, defaultCity: City) => {
      const parsed = parseExchangeCommand(text, { age: 30, source: "thread", defaultCity });
      return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft.city : parsed.kind;
    };
    expect(cityOf("LIST The New Yorker back issues 2019-2024 $15", "sf")).toBe("sf");
    expect(cityOf("ISO sober roommate for a shared 2br, $1100/mo", "nyc")).toBe("nyc");
    expect(cityOf("LIST Chicagoan deep dish pan $20", "nyc")).toBe("nyc");
    expect(cityOf("LIST road bike $300, pickup in Brooklyn", "sf")).toBe("nyc");
    expect(cityOf("LIST road bike $300, pickup in Chicago", "nyc")).toBe("chicago");
  });

  test("Wave 5 security regressions: validateExternalUrl path locking, venue contact leak, AMBER HITL fail-closed, redirect error, and streaming cap", async () => {
    expect(validateExternalUrl("https://evil.com@www.meetup.com/x")).toBeNull();
    expect(validateExternalUrl("https://user:pass@lu.ma/evt")).toBeNull();
    expect(validateExternalUrl("https://bit.ly/abc")).toBeNull();
    expect(validateExternalUrl("https://1.2.3.4/events")).toBeNull();
    expect(validateExternalUrl("https://www.meetup.com/a/../secret")).toBeNull();
    expect(validateExternalUrl("https://lu.ma/evt?email=bob@example.com")).toBeNull();
    expect(validateExternalUrl("https://lu.ma/evt?call=212-555-0199")).toBeNull();
    expect(validateExternalUrl("https://lu.ma/evt#2125550199")).toBeNull();
    expect(validateExternalUrl("https://facebook.com/john.doe")).toBeNull();
    expect(validateExternalUrl("https://www.facebook.com/marketplace/item/123")).toBe("https://www.facebook.com/marketplace/item/123");
    expect(validateExternalUrl("https://news.ycombinator.com/item?id=42001999")).toBe("https://news.ycombinator.com/item?id=42001999");
    expect(validateExternalUrl("https://newyork.craigslist.org/sub/d/sunny-sublet/900001.html")).toBe("https://newyork.craigslist.org/sub/d/sunny-sublet/900001.html");

    const clock = new SimClock(START_MS);
    const venueLeak = screenExternalRecommendation(
      {
        id: "venue-leak-1",
        provider: "meetup",
        kind: "ExtPublicEvent",
        domain: "friendship",
        title: "Weekend Reading Club",
        summary: "Quiet Sunday reading session.",
        venue: "Text 212-555-0199 for door code",
        url: "https://www.meetup.com/nyc-books/events/101/",
      },
      "nyc",
      clock,
    );
    expect(venueLeak.ok).toBe(false);
    if (!venueLeak.ok) expect(venueLeak.reason).toBe("raw_contact_in_external_copy");

    // AMBER public_syndicated_feed fail-closed without HITL approval
    let amberCalls = 0;
    const amberProvider: ExternalRecProvider = {
      id: "craigslist" as ExternalRecProviderId,
      supportedDomains: ["exchange"],
      supportedKinds: ["ExtClassifiedExchange"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_syndicated_feed",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 30,
        cityLimitPerHour: 10,
        burst: 2,
        maxConcurrency: 1,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      fetchCandidates: async () => {
        amberCalls += 1;
        return {
          ok: true,
          provider: "craigslist",
          status: 200,
          candidates: [
            {
              id: "amber-bike-1",
              provider: "craigslist",
              kind: "ExtClassifiedExchange",
              domain: "exchange",
              category: "items",
              title: "Commuter Bike $350",
              summary: "Clean bike in Brooklyn.",
              url: "https://newyork.craigslist.org/brk/bik/d/bike/778899.html",
              priceCents: 35_000,
            },
          ],
        };
      },
    };

    const failClosedComposite = new CompositeExternalRecProvider({
      clock,
      providers: [amberProvider],
      allowLiveNetwork: true,
    });
    const blockedAmber = await failClosedComposite.query({
      appId: "ntwrk",
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      category: "items_bikes",
      memberAge: 28,
      candidateTags: [],
    });
    expect(blockedAmber.items).toHaveLength(0);
    expect(blockedAmber.blockedReason).toBe("amber_hitl_approval_required");
    expect(amberCalls).toBe(0);

    const optInComposite = new CompositeExternalRecProvider({
      clock,
      providers: [amberProvider],
      allowLiveNetwork: true,
      env: { NETWORK_EXTERNAL_SYNDICATED_HITL_APPROVED: "1" },
    });
    const allowedAmber = await optInComposite.query({
      appId: "ntwrk",
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      category: "items_bikes",
      memberAge: 28,
      candidateTags: [],
    });
    expect(allowedAmber.ok).toBe(true);
    expect(allowedAmber.items).toHaveLength(1);
    expect(amberCalls).toBe(1);

    const hnInits: Array<RequestInit | undefined> = [];
    const oversizedHn = await new HnHiringProvider().fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      {
        clock,
        allowLiveNetwork: true,
        fetchImpl: async (_url, init) => {
          hnInits.push(init);
          return textResponse("x".repeat(2048));
        },
        timeoutMs: 3000,
        maxResponseBytes: 512,
        userAgent: "test",
        env: {},
      },
    );
    expect(hnInits[0]?.redirect).toBe("error");
    expect(oversizedHn.ok).toBe(false);
    expect(oversizedHn.errorReason).toBe("response_too_large");

    // Non-finite / NaN memberAge fails closed (never treated as adult).
    const nanAgeResult = await optInComposite.query({
      appId: "ntwrk",
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      category: "items_bikes",
      memberAge: Number.NaN,
      candidateTags: [],
    });
    expect(nanAgeResult.ok).toBe(false);
    expect(nanAgeResult.blockedReason).toBe("age_ineligible");
    expect(nanAgeResult.items).toHaveLength(0);
  });
});

describe("external-recs: Wave 3A accuracy, real tags, past-event filtering, universal red lines, local ranking, and migration 0126", () => {
  test("zero tag falsification across Meetup, Luma, Eventbrite, and Partiful: extracts real tags and never copies unrelated query.publicTags", async () => {
    const clock = new SimClock(START_MS);
    const fetchMock: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      if (url.includes("meetup.com")) {
        return jsonResponse({
          data: {
            keywordSearch: {
              edges: [
                {
                  node: {
                    result: {
                      id: "m-books",
                      title: "Sunday Book Club & Espresso",
                      description: "Morning reading and coffee chat in Brooklyn",
                      eventUrl: "https://www.meetup.com/nyc-books/events/m-books/",
                      dateTime: "2026-11-22T15:00:00Z",
                      venue: { name: "McNally Jackson Cafe" },
                    },
                  },
                },
                {
                  node: {
                    result: {
                      id: "m-generic",
                      title: "Quarterly Logistics Briefing",
                      description: "Open neighborhood scheduling updates",
                      eventUrl: "https://www.meetup.com/nyc-briefing/events/m-generic/",
                      dateTime: "2026-11-23T15:00:00Z",
                      venue: { name: "Westside Room 4B" },
                    },
                  },
                },
              ],
            },
          },
        });
      }
      if (url.includes("/v1/calendars/events/list")) {
        return jsonResponse({
          entries: [
            {
              event: {
                api_id: "luma-chess",
                name: "Park Slope Chess Club",
                description: "Casual rapid chess matches",
                url: "https://lu.ma/park-slope-chess",
                start_at: "2026-11-22T16:00:00Z",
                geo_address_info: { city: "New York", full_address: "Park Slope, New York, NY" },
              },
            },
          ],
        });
      }
      if (url.includes("www.eventbrite.com/d/ny--new-york/")) {
        return textResponse(
          `<html><script type="application/ld+json">${JSON.stringify({
            "@type": "Event",
            name: "Williamsburg Pottery & Ceramics Workshop",
            description: "Beginner wheel pottery class in Williamsburg",
            url: "https://www.eventbrite.com/e/williamsburg-pottery-101",
            startDate: "2026-11-23T18:00:00Z",
            location: { name: "Clay Studio" },
          })}</script></html>`,
        );
      }
      if (url.includes("partiful.com")) {
        return textResponse(
          `<html><script type="application/ld+json">${JSON.stringify({
            "@type": "Event",
            name: "Sunday Board Games Afternoon",
            description: "Bring a tabletop eurogame to play",
            url: "https://partiful.com/e/gameNight99",
            startDate: "2026-11-24T17:00:00Z",
            location: { name: "Cobble Hill Lounge" },
          })}</script></html>`,
        );
      }
      return jsonResponse({}, 404);
    };

    const ctx = {
      clock,
      allowLiveNetwork: true,
      fetchImpl: fetchMock,
      timeoutMs: 5000,
      maxResponseBytes: 256 * 1024,
      userAgent: "test-agent",
      env: {
        MEETUP_OAUTH_ACCESS_TOKEN: "m-tok",
        LUMA_API_KEY: "l-key",
        EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1",
      },
    };
    const unrelatedQuery = {
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      publicTags: ["interest:sailing", "interest:jazz"],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 5,
    };

    const meetupRes = await new MeetupEventsProvider().fetchCandidates(unrelatedQuery, ctx);
    expect(meetupRes.candidates).toHaveLength(2);
    expect(meetupRes.candidates[0]!.tags).toContain("interest:books");
    expect(meetupRes.candidates[0]!.tags).not.toContain("interest:sailing");
    expect(meetupRes.candidates[0]!.tags).not.toContain("interest:jazz");
    expect(meetupRes.candidates[1]!.tags).toEqual(["meetup"]);

    const lumaRes = await new LumaEventsProvider().fetchCandidates(unrelatedQuery, ctx);
    expect(lumaRes.candidates).toHaveLength(1);
    expect(lumaRes.candidates[0]!.tags).toContain("interest:chess");
    expect(lumaRes.candidates[0]!.tags).not.toContain("interest:sailing");

    const ebRes = await new EventbriteEventsProvider().fetchCandidates(unrelatedQuery, ctx);
    expect(ebRes.candidates).toHaveLength(1);
    expect(ebRes.candidates[0]!.tags).toContain("interest:ceramics");
    expect(ebRes.candidates[0]!.tags).not.toContain("interest:sailing");

    const partifulRes = await new PartifulMemberEventsProvider({
      submittedUrlsByCity: { nyc: ["https://partiful.com/e/gameNight99"] },
    }).fetchCandidates(unrelatedQuery, ctx);
    expect(partifulRes.candidates).toHaveLength(1);
    expect(partifulRes.candidates[0]!.tags).toContain("interest:board_games");
    expect(partifulRes.candidates[0]!.tags).not.toContain("interest:sailing");
  });

  test("past events (startsAt <= nowMs) are filtered out in Luma, Eventbrite, Meetup, Partiful, and cached composite reads", async () => {
    const clock = new SimClock(START_MS);
    const lumaHtml = `<html><script type="application/ld+json">${JSON.stringify([
      {
        "@type": "Event",
        name: "Yesterday Coffee Chat",
        description: "Already ended",
        url: "https://lu.ma/past-coffee",
        startDate: "2026-11-14T15:00:00Z",
        location: { name: "West Village Cafe" },
      },
      {
        "@type": "Event",
        name: "Tomorrow Coffee Chat",
        description: "Upcoming morning coffee",
        url: "https://lu.ma/future-coffee",
        startDate: "2026-11-16T15:00:00Z",
        location: { name: "West Village Cafe" },
      },
    ])}</script></html>`;

    const ebHtml = `<html><script type="application/ld+json">${JSON.stringify([
      {
        "@type": "Event",
        name: "Ended Pottery Session",
        description: "Ended an hour ago",
        url: "https://www.eventbrite.com/e/past-pottery-1",
        startDate: "2026-11-15T13:00:00Z",
        location: { name: "Clay Studio" },
      },
      {
        "@type": "Event",
        name: "Next Week Pottery Session",
        description: "Upcoming ceramics class",
        url: "https://www.eventbrite.com/e/future-pottery-2",
        startDate: "2026-11-20T18:00:00Z",
        location: { name: "Clay Studio" },
      },
    ])}</script></html>`;

    const baseQuery = {
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      publicTags: [],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 5,
    };

    const lumaParsed = parseLumaPublicCityHtml(lumaHtml, "nyc", baseQuery, 3_600_000, START_MS);
    expect(lumaParsed.map(c => c.url)).toEqual(["https://lu.ma/future-coffee"]);

    const ebParsed = parseEventbriteCityJsonLd(ebHtml, "nyc", baseQuery, 3_600_000, START_MS);
    expect(ebParsed.map(c => c.url)).toEqual(["https://www.eventbrite.com/e/future-pottery-2"]);

    const fetchMock: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      if (url.includes("/v1/calendars/events/list")) {
        return jsonResponse({
          entries: [
            {
              event: {
                api_id: "past-1",
                name: "Expired Luma Mixer",
                description: "Old event",
                url: "https://lu.ma/expired-1",
                start_at: "2026-11-10T18:00:00Z",
                geo_address_info: { city: "New York" },
              },
            },
            {
              event: {
                api_id: "soon-2",
                name: "Soon Luma Coffee",
                description: "Starts in two hours",
                url: "https://lu.ma/soon-2",
                start_at: "2026-11-15T16:00:00Z",
                geo_address_info: { city: "New York" },
              },
            },
          ],
        });
      }
      if (url.includes("/v3/organizations/org-1/events/")) {
        return jsonResponse({
          events: [
            {
              id: "eb-past",
              name: { text: "Past Org Event" },
              description: { text: "Already happened" },
              url: "https://www.eventbrite.com/e/eb-past-1",
              start: { utc: "2026-11-15T14:00:00Z" },
              venue: { name: "SoHo Hall", address: { city: "New York" } },
            },
            {
              id: "eb-future",
              name: { text: "Future Org Event" },
              description: { text: "Upcoming reading club" },
              url: "https://www.eventbrite.com/e/eb-future-2",
              start: { utc: "2026-11-18T16:00:00Z" },
              venue: { name: "SoHo Hall", address: { city: "New York" } },
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [new LumaEventsProvider(), new EventbriteEventsProvider()],
      fetchImpl: fetchMock,
      allowLiveNetwork: true,
      env: {
        LUMA_API_KEY: "l-key",
        EVENTBRITE_API_TOKEN: "eb-tok",
        EVENTBRITE_ORG_ID: "org-1",
      },
    });

    const first = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 28,
      candidateTags: [],
      limit: 5,
    });
    expect(first.items.map(i => i.url).sort()).toEqual([
      "https://lu.ma/soon-2",
      "https://www.eventbrite.com/e/eb-future-2",
    ]);

    clock.advance(3 * 3_600_000);
    const afterStart = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 28,
      candidateTags: [],
      limit: 5,
    });
    expect(afterStart.cacheHit).toBe(true);
    expect(afterStart.items.map(i => i.url)).toEqual(["https://www.eventbrite.com/e/eb-future-2"]);
  });

  test("eventPassesRedLines uses local city timezone for isAfterDark and CompositeExternalRecProvider enforces red lines on ExtPublicEvent and ExtPublicMunicipalEvent", async () => {
    const utcEveningNycAfternoonSf = Date.parse("2026-11-20T01:30:00Z");
    const utcDaytimeNyc = Date.parse("2026-11-20T18:00:00Z");

    expect(
      eventPassesRedLines(
        { title: "Reading Club", summary: "Book swap", startsAt: utcEveningNycAfternoonSf },
        { daytimeOnly: true },
        "nyc",
      ),
    ).toBe(false);
    expect(
      eventPassesRedLines(
        { title: "Reading Club", summary: "Book swap", startsAt: utcEveningNycAfternoonSf },
        { daytimeOnly: true },
        "sf",
      ),
    ).toBe(true);
    expect(
      eventPassesRedLines(
        { title: "Reading Club", summary: "Book swap", startsAt: utcDaytimeNyc },
        { daytimeOnly: true },
        "nyc",
      ),
    ).toBe(true);
    expect(
      eventPassesRedLines(
        { title: "Evening Mixer", summary: "Starts at 9pm" },
        { daytimeOnly: true },
        "nyc",
      ),
    ).toBe(false);

    const clock = new SimClock(START_MS);
    const customEventsProvider: ExternalRecProvider = {
      id: "luma",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 100,
        cityLimitPerHour: 50,
        burst: 5,
        maxConcurrency: 2,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      fetchCandidates: async () => ({
        ok: true,
        provider: "luma",
        status: 200,
        candidates: [
          {
            id: "pub-bar-crawl",
            provider: "luma",
            kind: "ExtPublicEvent",
            domain: "friendship",
            title: "East Village Bar Crawl",
            summary: "Craft beer taproom crawl with drinks",
            url: "https://lu.ma/ev-bar-crawl",
            venue: "St Marks Taproom",
            startsAt: utcDaytimeNyc,
            tags: ["luma"],
          },
          {
            id: "pub-after-dark-books",
            provider: "luma",
            kind: "ExtPublicEvent",
            domain: "friendship",
            title: "Quiet Reading Room",
            summary: "Silent book club",
            url: "https://lu.ma/late-reading-room",
            venue: "SoHo Library Annex",
            startsAt: utcEveningNycAfternoonSf,
            tags: ["interest:books"],
          },
          {
            id: "pub-hike",
            provider: "luma",
            kind: "ExtPublicEvent",
            domain: "friendship",
            title: "Hudson Trail 5k Hike",
            summary: "Brisk morning trail hike",
            url: "https://lu.ma/hudson-trail-hike",
            venue: "Riverside Trailhead",
            startsAt: utcDaytimeNyc,
            tags: ["interest:hiking"],
          },
          {
            id: "pub-daytime-coffee",
            provider: "luma",
            kind: "ExtPublicEvent",
            domain: "friendship",
            title: "Morning Coffee & Sketchbook Meetup",
            summary: "Calm daytime cafe drawing session",
            url: "https://lu.ma/daytime-sketch",
            venue: "Flatiron Cafe",
            startsAt: utcDaytimeNyc,
            tags: ["interest:coffee", "art_type:visual_art"],
          },
        ],
      }),
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [customEventsProvider],
      allowLiveNetwork: true,
    });

    const filtered = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 29,
      candidateTags: [],
      redLines: { strictSober: true, daytimeOnly: true, lowWalking: true },
      limit: 5,
    });
    expect(filtered.ok).toBe(true);
    expect(filtered.items.map(i => i.id)).toEqual(["pub-daytime-coffee"]);
  });

  test("CompositeExternalRecProvider keeps bar, pub and drinks singles events from a non-drinker", async () => {
    const startsAt = Date.parse("2026-11-20T18:00:00Z");
    const singles = (id: string, title: string, venue: string) => ({
      id, provider: "luma" as const, kind: "ExtLoveSingles" as const, domain: "love" as const,
      title, summary: "Meet other singles", url: `https://lu.ma/${id}`, venue, startsAt, tags: ["luma"],
    });
    let candidates = [
      singles("rooftop-bars", "Singles Night across Two Rooftop Bars", "Midtown Rooftop"),
      singles("hotel-bar", "Speed Dating at a Hotel Bar", "Midtown Hotel"),
      singles("pub-trivia", "Pub Trivia for Singles", "The Local, East Village"),
      singles("tavern", "Singles Night at the Corner Tavern", "East Village"),
      singles("friday-drinks", "Friday Drinks for Singles", "Flatiron"),
      singles("wine-paint", "Wine & Paint Singles Night", "SoHo Art Studio"),
      singles("beer-games", "Beer & Board Games for Singles", "Williamsburg"),
      singles("juice-bar", "Juice Bar Singles Brunch", "West Village"),
      singles("coffee-bar", "Coffee Bar Speed Dating", "Flatiron"),
      singles("espresso-bar", "Espresso Bar Singles Meetup", "Nolita"),
      singles("mocktail-bar", "Mocktail Bar Singles Social", "SoHo"),
      singles("sober-bar", "Sober Bar Singles Night", "Williamsburg"),
      singles("soft-drinks", "Singles Picnic with Soft Drinks", "Central Park"),
      singles("na-beer", "Speed Dating with Non-Alcoholic Beer", "Chelsea"),
      singles("board-games", "Singles Board Game Afternoon", "Flatiron Cafe"),
    ];
    const singlesProvider: ExternalRecProvider = {
      id: "luma",
      supportedDomains: ["love"],
      supportedKinds: ["ExtLoveSingles"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 100,
        cityLimitPerHour: 50,
        burst: 5,
        maxConcurrency: 2,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      fetchCandidates: async () => ({
        ok: true,
        provider: "luma",
        status: 200,
        candidates,
      }),
    };
    const query = (redLines?: { nonDrinker: boolean }) => new CompositeExternalRecProvider({
      clock: new SimClock(START_MS),
      providers: [singlesProvider],
      allowLiveNetwork: true,
    }).query({
      appId: "love",
      city: "nyc",
      domain: "love",
      kind: "ExtLoveSingles",
      memberAge: 29,
      candidateTags: [],
      ...(redLines ? { redLines } : {}),
      limit: 20,
    });

    const open = await query();
    expect(open.items).toHaveLength(15);
    const nonDrinker = await query({ nonDrinker: true });
    expect(nonDrinker.ok).toBe(true);
    expect(nonDrinker.items.map(i => i.id).sort()).toEqual([
      "board-games", "coffee-bar", "espresso-bar", "juice-bar", "mocktail-bar", "na-beer", "sober-bar", "soft-drinks",
    ]);

    // Hyphenated qualifiers read the same as the spaced ones.
    candidates = [
      singles("juice-bar-hyphen", "Juice-Bar Singles Brunch", "West Village"),
      singles("coffee-bar-hyphen", "Coffee-Bar Speed Dating", "Flatiron"),
      singles("mocktail-bar-hyphen", "Mocktail-Bar Social", "SoHo"),
      singles("soft-drinks-hyphen", "Singles Picnic with Soft-Drinks", "Central Park"),
      singles("na-drinks-hyphen", "Speed Dating with Non-Alcoholic-Drinks", "Chelsea"),
      singles("wine-bar-hyphen", "Wine-Bar Singles Social", "West Village"),
      singles("beer-garden-hyphen", "Beer-Garden Singles Meetup", "Williamsburg"),
    ];
    expect((await query()).items).toHaveLength(7);
    expect((await query({ nonDrinker: true })).items.map(i => i.id).sort()).toEqual([
      "coffee-bar-hyphen", "juice-bar-hyphen", "mocktail-bar-hyphen", "na-drinks-hyphen", "soft-drinks-hyphen",
    ]);
  });

  test("PublicAtsJobsProvider extracts real role/skill tags, filters unrelated roles, parses compensation into priceCents, and prefers recent postings; HnHiringProvider filters stale and non-hiring hits", async () => {
    const clock = new SimClock(START_MS);
    expect(parseCompensationCents("$210k - $250k + equity")).toBe(Math.round((230_000 * 100) / 12));
     expect(parseCompensationCents("$0.4M - $0.5M + equity")).toBe(Math.round((450_000 * 100) / 12));
      expect(parseCompensationCents("$1.5M - $2M per year")).toBeUndefined();
    expect(parseCompensationCents("$80 - $100/hr")).toBe(9_000);
    expect(parseCompensationCents("$12,000/mo")).toBe(1_200_000);
    expect(parseCompensationCents("$80/hr - $100/hr")).toBe(9_000);
    expect(parseCompensationCents("$100k/year - $150k/year")).toBe(Math.round((125_000 * 100) / 12));
    expect(parseCompensationCents("$80/hr - $100/day")).toBeUndefined();
    expect(parseCompensationCents("$2k - $3k/week")).toBe(Math.round((2_500 * 100 * 52) / 12));
    expect(parseCompensationCents("$1,000/week - $1,200/week")).toBe(Math.round((1_100 * 100 * 52) / 12));
    expect(parseCompensationCents("$2,500/week")).toBe(Math.round((2_500 * 100 * 52) / 12));
    expect(parseCompensationCents("$2,500 per week")).toBe(Math.round((2_500 * 100 * 52) / 12));
    expect(parseCompensationCents("$2,500 weekly")).toBe(Math.round((2_500 * 100 * 52) / 12));
    expect(parseCompensationCents("$2,500/wk")).toBe(Math.round((2_500 * 100 * 52) / 12));
    expect(parseCompensationCents("$5,000/biweekly")).toBe(Math.round((5_000 * 100 * 26) / 12));
    expect(parseCompensationCents("$5,000 bi-weekly")).toBe(1_083_333);
    expect(parseCompensationCents("$5,000 every two weeks")).toBe(Math.round((5_000 * 100 * 26) / 12));
    expect(parseCompensationCents("$2k - $3k bi-weekly")).toBe(Math.round((2_500 * 100 * 26) / 12));
    expect(parseCompensationCents("$6,000 monthly")).toBe(600_000);
    expect(parseCompensationCents("$5,000 year-end bonus")).toBe(500_000);
    expect(parseCompensationCents("$500 week one bonus")).toBe(50_000);
    expect(parseCompensationCents("$2,500 a week")).toBe(1_083_333);
    expect(parseCompensationCents("$2k to $3k / week")).toBe(1_083_333);
    expect(parseCompensationCents("$5,000 / 2 weeks")).toBe(1_083_333);
    expect(parseCompensationCents("$1,000/wk - $1,400 / month")).toBeUndefined();
    expect(parseCompensationCents("$1000/week - $1200/bi-weekly")).toBeUndefined();
    expect(parseCompensationCents("$2,500/week - $10,000/month")).toBeUndefined();

    const seenHnUrls: string[] = [];
    const fetchMock: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      if (url.includes("api.ashbyhq.com/posting-api/job-board/acme")) {
        return jsonResponse({
          jobs: [
            {
              id: "sales-1",
              title: "Enterprise Account Executive",
              department: "Sales",
              location: "New York, NY",
              publishedAt: "2026-11-14T10:00:00Z",
              descriptionPlain: "Close enterprise SaaS deals",
              compensation: { compensationTierSummary: "$180k - $220k OTE" },
            },
            {
              id: "be-old",
              title: "Backend Engineer",
              department: "Engineering",
              location: "New York, NY",
              publishedAt: "2026-09-01T10:00:00Z",
              descriptionPlain: "Build Postgres API services",
              compensation: { compensationTierSummary: "$170k - $190k" },
            },
            {
              id: "be-new",
              title: "Senior Backend Postgres Engineer",
              department: "Infrastructure",
              location: "New York, NY",
              publishedAt: "2026-11-13T10:00:00Z",
              descriptionPlain: "Distributed Postgres storage and TypeScript backend services",
              compensation: { compensationTierSummary: "$210k - $250k + equity" },
            },
          ],
        });
      }
      if (url.includes("hn.algolia.com")) {
        seenHnUrls.push(url);
        const nowSec = Math.floor(START_MS / 1000);
        return jsonResponse({
          hits: [
            {
              objectID: "9000001",
              created_at_i: nowSec - 60 * 86_400,
              story_title: "Ask HN: Who is hiring? (September 2026)",
              comment_text: "OldCo | Senior Backend Engineer | NYC | Postgres",
            },
            {
              objectID: "9000002",
              created_at_i: nowSec - 3 * 86_400,
              story_title: "Show HN: My weekend sourdough recipe",
              comment_text: "I baked this in NYC and loved the crust",
            },
            {
              objectID: "9000003",
              created_at_i: nowSec - 5 * 86_400,
              story_title: "Ask HN: Who is hiring? (November 2026)",
              comment_text: "FreshLabs | Staff Backend Engineer | NYC Hybrid | $200k - $240k | Postgres & distributed systems",
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const ctx = {
      clock,
      allowLiveNetwork: true,
      fetchImpl: fetchMock,
      timeoutMs: 5000,
      maxResponseBytes: 256 * 1024,
      userAgent: "test-agent",
      env: {},
    };

    const atsRes = await new PublicAtsJobsProvider([
      { system: "ashby", slug: "acme", companyName: "Acme" },
    ]).fetchCandidates(
      {
        city: "nyc",
        domain: "career",
        kind: "ExtJobOrGig",
        publicTags: ["skill:backend_postgres"],
        audienceCeiling: "AudienceAdult18",
        limit: 5,
      },
      ctx,
    );
    expect(atsRes.ok).toBe(true);
    expect(atsRes.candidates.map(c => c.id)).toEqual([
      "ats:ashby:acme:be-new",
      "ats:ashby:acme:be-old",
    ]);
    expect(atsRes.candidates[0]!.priceCents).toBe(Math.round((230_000 * 100) / 12));
    expect(atsRes.candidates[0]!.tags).toContain("skill:backend_postgres");
    expect(atsRes.candidates[0]!.tags).not.toContain("job_type:sales_gtm");

    const hnRes = await new HnHiringProvider().fetchCandidates(
      {
        city: "nyc",
        domain: "career",
        kind: "ExtJobOrGig",
        publicTags: ["skill:backend_postgres"],
        audienceCeiling: "AudienceAdult18",
        limit: 5,
      },
      ctx,
    );
    expect(seenHnUrls[0]).toContain("numericFilters=created_at_i%3E");
    expect(hnRes.ok).toBe(true);
    expect(hnRes.candidates.map(c => c.id)).toEqual(["hn-hiring:9000003"]);
    expect(hnRes.candidates[0]!.tags).toContain("skill:backend_postgres");
    expect(hnRes.candidates[0]!.priceCents).toBe(Math.round((220_000 * 100) / 12));
  });

  test("MunicipalOpenDataProvider extracts real activity tags and ranks matching interests ahead of unrelated rows; LocalExchangeDeepLinkProvider parameterizes URLs safely with zero PII", async () => {
    const rows = [
      {
        event_id: "m-1",
        event_name: "Park Stewardship Permit Notice",
        description: "General community pavilion hours",
        location: "Central Park",
        start_time: "2026-11-17T15:00:00Z",
      },
      {
        event_id: "m-2",
        event_name: "Washington Square Saturday Chess Meetup",
        description: "Free outdoor rapid chess boards for all ages",
        location: "Washington Square Park",
        start_time: "2026-11-18T16:00:00Z",
      },
      {
        event_id: "m-3",
        event_name: "Prospect Park Guided Birding & Nature Walk",
        description: "Morning botanical walk with park rangers",
        location: "Prospect Park",
        start_time: "2026-11-19T14:00:00Z",
      },
    ];
    const rankedMuni = parseMunicipalOpenDataRows(rows, "nyc", START_MS, 2, ["interest:chess"]);
    expect(rankedMuni).toHaveLength(2);
    expect(rankedMuni[0]!.id).toBe("muni_nyc_m-2");
    expect(rankedMuni[0]!.tags).toContain("interest:chess");
    expect(rankedMuni[0]!.vettedAllAges).toBe(true);

    const parameterized = parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc?sort_by=listed_desc", {
      city: "nyc",
      neighborhood: "Williamsburg",
      maxBudgetCents: 280_000,
      publicTags: ["housing_type:sublet"],
    });
    expect(parameterized).toContain("area=williamsburg");
    expect(parameterized).toContain("price=-2800");
    expect(validateExternalUrl(parameterized)).toBe(parameterized);

    const piiIgnored = parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc?sort_by=listed_desc", {
      city: "nyc",
      neighborhood: "Jane Doe 212-555-0199",
      maxBudgetCents: 250_000,
    });
    expect(piiIgnored).not.toContain("jane");
    expect(piiIgnored).not.toContain("555");
    expect(piiIgnored).toContain("price=-2500");
    expect(validateExternalUrl(piiIgnored)).toBe(piiIgnored);

    const clock = new SimClock(START_MS);
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [new LocalExchangeDeepLinkProvider()],
      allowLiveNetwork: false,
    });
    const exchangeRes = await composite.query({
      appId: "ntwrk",
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      category: "housing_apt",
      memberAge: 28,
      candidateTags: ["housing_type:studio"],
      memberNeighborhood: "Williamsburg",
      maxBudgetCents: 300_000,
      limit: 5,
    });
    expect(exchangeRes.ok).toBe(true);
    const se = exchangeRes.items.find(i => i.url.includes("streeteasy.com"));
    expect(se?.url).toContain("area=williamsburg");
    expect(se?.url).toContain("price=-3000");
    expect(exchangeRes.items.every(i => validateExternalUrl(i.url) !== null)).toBe(true);
  });

  test("CompositeExternalRecProvider ranks multi-provider results by tag + neighborhood + schedule + budget relevance and interleaves providers", async () => {
    const clock = new SimClock(START_MS);
    const seenQueries: unknown[] = [];

    const providerA: ExternalRecProvider = {
      id: "meetup",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 100,
        cityLimitPerHour: 50,
        burst: 5,
        maxConcurrency: 2,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      fetchCandidates: async (q) => {
        seenQueries.push(q);
        return {
          ok: true,
          provider: "meetup",
          status: 200,
          candidates: [
            {
              id: "meetup-generic-far",
              provider: "meetup",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "General Networking Mixer",
              summary: "Paid mixer in Midtown",
              url: "https://www.meetup.com/nyc-mix/events/1/",
              venue: "Midtown Tower",
              startsAt: START_MS + 10 * 24 * 3_600_000,
              priceCents: 6_500,
              tags: ["meetup"],
            },
            {
              id: "meetup-chess-a",
              provider: "meetup",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "Williamsburg Chess Social One",
              summary: "Free weekend chess boards in Williamsburg",
              url: "https://www.meetup.com/nyc-chess/events/2/",
              venue: "Williamsburg Cafe",
              startsAt: Date.parse("2026-11-21T16:00:00Z"),
              priceCents: 0,
              tags: ["interest:chess"],
            },
            {
              id: "meetup-chess-b",
              provider: "meetup",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "Williamsburg Chess Social Two",
              summary: "Another free chess session in Williamsburg",
              url: "https://www.meetup.com/nyc-chess/events/3/",
              venue: "Williamsburg Commons",
              startsAt: Date.parse("2026-11-21T17:00:00Z"),
              priceCents: 0,
              tags: ["interest:chess"],
            },
          ],
        };
      },
    };

    const providerB: ExternalRecProvider = {
      id: "luma",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: providerA.pacing,
      isConfigured: () => true,
      fetchCandidates: async (q) => {
        seenQueries.push(q);
        return {
          ok: true,
          provider: "luma",
          status: 200,
          candidates: [
            {
              id: "luma-chess-best",
              provider: "luma",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "Williamsburg Rapid Chess & Coffee",
              summary: "Free Saturday morning chess club in Williamsburg",
              url: "https://lu.ma/williamsburg-rapid-chess",
              venue: "Williamsburg Coffee Roasters",
              startsAt: Date.parse("2026-11-21T16:00:00Z"),
              priceCents: 0,
              tags: ["interest:chess", "interest:coffee"],
            },
          ],
        };
      },
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [providerA, providerB],
      allowLiveNetwork: true,
    });

    const queryOpts = {
      appId: "friendship" as const,
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      memberAge: 29,
      candidateTags: ["interest:chess", "interest:coffee"],
      memberName: "Alex Secret",
      memberNeighborhood: "Williamsburg",
      freeSlots: [{ weekday: 5, startHour: 10, endHour: 13 }],
      maxBudgetCents: 2_000,
      limit: 3,
    };

    const res = await composite.query(queryOpts);
    expect(res.ok).toBe(true);
    expect(res.items).toHaveLength(3);
    expect(res.items[0]!.id).toBe("luma-chess-best");
    expect(res.items.some(i => i.id === "meetup-generic-far")).toBe(false);
    expect(new Set(res.items.map(i => i.provider)).size).toBe(2);

    const outboundJson = JSON.stringify(seenQueries).toLowerCase();
    expect(outboundJson).not.toContain("secret");
    expect(outboundJson).not.toContain("williamsburg");

    const topScore = scoreExternalRecommendation(res.items[0]!, queryOpts, START_MS);
    const secondScore = scoreExternalRecommendation(res.items[1]!, queryOpts, START_MS);
    expect(topScore).toBeGreaterThanOrEqual(secondScore);
    const directRanked = rankExternalRecommendations(res.items, queryOpts, START_MS, 2);
    expect(directRanked[0]!.id).toBe("luma-chess-best");
  });

  test.skipIf(!pgAvailable)("a saved list is a list in the database and answers after a restart without a new request to the source", async () => {
    const url = await migratedDb("external_rec_cache_list");
    const sql = new SQL({ url, max: 2 });
    try {
      const clock = new SimClock(START_MS);
      const ask = { appId: "friendship", city: "sf", domain: "friendship", kind: "ExtPublicEvent", memberAge: 26, candidateTags: [] } as const;
      const start = () => new CompositeExternalRecProvider({ clock, providers: [new SimulatedExternalProvider()], allowLiveNetwork: false, sql });
      const first = await start().query(ask);
      expect(first).toMatchObject({ ok: true, cacheHit: false });
      expect(first.items.length).toBeGreaterThan(0);
      expect(await sql`select jsonb_typeof(items) as kind from platform.external_rec_cache`).toEqual([{ kind: "array" }]);
      const second = await start().query(ask);
      expect(second).toMatchObject({ ok: true, cacheHit: true, providersCalled: [] });
      expect(second.items.map(i => i.id)).toEqual(first.items.map(i => i.id));
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test.skipIf(!pgAvailable)("migration 0126_external_prospect_recontact_count.sql is idempotent and enforces recontact_count >= 0 on platform.external_prospects", async () => {
    const migrationPath = resolve(import.meta.dirname, "../../db/migrations/0126_external_prospect_recontact_count.sql");
    const sqlText = readFileSync(migrationPath, "utf8");
    expect(sqlText.toLowerCase()).toContain("add column if not exists recontact_count");
    expect(sqlText.toLowerCase()).toContain("check (recontact_count >= 0)");

    const pgUrl = await migratedDb("external_prospect_recontact");
    const db = new SQL({ url: pgUrl, max: 1 });
    try {
      await db.unsafe(sqlText);
      await db.unsafe(sqlText);
      const cols = (await db`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'platform'
          and table_name = 'external_prospects'
          and column_name = 'recontact_count'
      `) as Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>;
      expect(cols).toHaveLength(1);
      expect(cols[0]!.data_type).toBe("integer");
      expect(cols[0]!.is_nullable).toBe("NO");
      expect(cols[0]!.column_default).toBe("0");
    } finally {
      await db.close();
      await dropDb(pgUrl);
    }
  });

  test("MunicipalOpenDataProvider uses verified NYC w3wp-dpdi endpoint, skips unconfigured Miami cleanly, and parses Miami override events", async () => {
    const provider = new MunicipalOpenDataProvider();
    const seenUrls: string[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify([
          {
            id: "mia-1",
            title: "Bayfront Park Community Yoga",
            description: "Free all ages morning yoga by the bay.",
            location: "Bayfront Park, Downtown Miami",
            starttime: "2026-11-16T14:00:00.000",
            categories: "Fitness|All Ages",
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const baseCtx = {
      clock: new SimClock(START_MS),
      fetchImpl,
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 1_000_000,
      userAgent: "TestAgent/1.0",
    };

    // Without override, Miami has no broken Socrata ID and returns empty cleanly.
    const noSlugRes = await provider.fetchCandidates(
      {
        city: "miami",
        domain: "friendship",
        kind: "ExtPublicMunicipalEvent",
        audienceCeiling: "AudienceAllAges",
        publicTags: ["interest:yoga"],
        limit: 5,
      },
      { ...baseCtx, env: {} },
    );
    expect(noSlugRes.ok).toBe(true);
    expect(noSlugRes.candidates).toEqual([]);
    expect(seenUrls).toHaveLength(0);

    // With dev loopback override, Miami parses naive local EST timestamp (14:00 EST = 19:00Z).
    const res = await provider.fetchCandidates(
      {
        city: "miami",
        domain: "friendship",
        kind: "ExtPublicMunicipalEvent",
        audienceCeiling: "AudienceAllAges",
        publicTags: ["interest:yoga"],
        limit: 5,
      },
      { ...baseCtx, env: { PLATFORM_ENV: "dev", MUNICIPAL_OPENDATA_BASE_URL: "http://127.0.0.1:4999/municipal" } },
    );
    expect(res.ok).toBe(true);
    expect(res.errorReason).toBeUndefined();
    expect(seenUrls[0]).toContain("http://127.0.0.1:4999/municipal/miami.json");
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.vettedAllAges).toBe(true);
    expect(res.candidates[0]!.tags).toContain("interest:yoga");
    expect(res.candidates[0]!.startsAt).toBe(Date.UTC(2026, 10, 16, 19, 0, 0));

    // NYC hits the verified NYC Parks w3wp-dpdi Socrata dataset.
    await provider.fetchCandidates(
      {
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicMunicipalEvent",
        audienceCeiling: "AudienceAllAges",
        publicTags: ["interest:yoga"],
        limit: 5,
      },
      { ...baseCtx, env: {} },
    );
    expect(seenUrls[1]).toContain("https://data.cityofnewyork.us/resource/w3wp-dpdi.json");
  });

  test("MunicipalOpenDataProvider paginates past 5000 Socrata rows and ranks a match on the last page", async () => {
    const rows = Array.from({ length: 5600 }, (_, i) => ({
      guid: String(1000 + i),
      title: i === 5599 ? "Washington Square Saturday Chess Meetup" : `Park Pavilion Notice ${i}`,
      description: i === 5599
        ? "Free outdoor rapid chess boards for all ages."
        : "General community pavilion hours for all ages.",
      location: i === 5599 ? "Washington Square Park" : "Central Park",
      parknames: i === 5599 ? "Washington Square Park" : "Central Park",
      starttime: i < 300 ? "2026-11-10T15:00:00.000" : "2026-11-18T15:00:00.000",
      endtime: i < 300 ? "2026-11-10T17:00:00.000" : "2026-11-18T17:00:00.000",
      categories: "Community|All Ages",
      link: { url: `https://www.nycgovparks.org/events/2026/11/18/notice-${i}` },
    }));
    const seenUrls: string[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      seenUrls.push(String(input));
      const url = new URL(String(input));
      let out = [...rows];
      const where = url.searchParams.get("$where");
      const lowerBound = where?.match(/starttime >= '([^']+)'/)?.[1];
      if (lowerBound) {
        out = out.filter(row => !row.starttime || row.starttime >= lowerBound);
      }
      const order = url.searchParams.get("$order");
      if (order) {
        const fields = order.split(",").map(part => part.trim().split(/\s+/)).filter(parts => parts[0]);
        out.sort((a, b) => {
          for (const [field, direction] of fields) {
            const av = String(a[field as keyof typeof a] ?? "");
            const bv = String(b[field as keyof typeof b] ?? "");
            if (av !== bv) return (av < bv ? -1 : 1) * (direction?.toUpperCase() === "DESC" ? -1 : 1);
          }
          return 0;
        });
      }
      const offset = Number(url.searchParams.get("$offset") ?? 0) || 0;
      const limit = Number(url.searchParams.get("$limit") ?? 1000) || 1000;
      out = out.slice(offset, offset + limit);
      const select = url.searchParams.get("$select");
      const projected = select
        ? out.map(row => Object.fromEntries(
            select.split(",").map(field => field.trim()).filter(field => field in row)
              .map(field => [field, row[field as keyof typeof row]]),
          ))
        : out;
      return jsonResponse(projected);
    };
    const res = await new MunicipalOpenDataProvider().fetchCandidates(
      {
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicMunicipalEvent",
        audienceCeiling: "AudienceAllAges",
        publicTags: ["interest:chess"],
        limit: 20,
      },
      {
        clock: new SimClock(START_MS),
        fetchImpl,
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 4_194_304,
        userAgent: "TestAgent/1.0",
        env: {},
      },
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(20);
    expect(res.candidates[0]!.id).toBe("muni_nyc_6599");
    expect(res.candidates[0]!.tags).toContain("interest:chess");
    const pageUrls = seenUrls.map(u => new URL(u));
    expect(pageUrls.map(u => u.searchParams.get("$offset"))).toEqual(
      ["0", "1000", "2000", "3000", "4000", "5000"],
    );
    for (const pageUrl of pageUrls) {
      expect(pageUrl.searchParams.get("$limit")).toBe("1000");
      expect(pageUrl.searchParams.get("$order")).toBe("starttime,guid");
      expect(pageUrl.searchParams.get("$where")).toContain("starttime >= '2026-11-15T09:00:00'");
    }
  });

  test("Eventbrite date-only startDate does not falsely trigger isAfterDark; Meetup keywordSearch passes lat/lon", async () => {
    const html = `<html><head><script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "ItemList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          item: {
            "@type": "Event",
            name: "Central Park Morning Coffee Walk",
            description: "Casual daytime walk",
            url: "https://www.eventbrite.com/e/central-park-walk-111",
            startDate: "2026-11-20",
            location: { "@type": "Place", name: "Central Park" },
          },
        },
        {
          "@type": "ListItem",
          position: 2,
          item: {
            "@type": "Event",
            name: "Late Night Rooftop Mixer",
            description: "Evening party starting at 9 pm",
            url: "https://www.eventbrite.com/e/rooftop-night-222",
            startDate: "2026-11-20",
            location: { "@type": "Place", name: "SoHo Rooftop" },
          },
        },
      ],
    })}</script></head></html>`;

    const ebParsed = parseEventbriteCityJsonLd(
      html,
      "nyc",
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", audienceCeiling: "AudienceAdult18", publicTags: [], limit: 5 },
      3_600_000,
      START_MS,
    );
    expect(ebParsed).toHaveLength(2);
    expect(ebParsed[0]!.startsAt).toBeUndefined();
    expect(eventPassesRedLines(ebParsed[0]!, { daytimeOnly: true }, "nyc")).toBe(true);
    expect(eventPassesRedLines(ebParsed[1]!, { daytimeOnly: true }, "nyc")).toBe(false);

    let capturedBody: { query?: string; variables?: Record<string, unknown> } = {};
    const meetup = new MeetupEventsProvider();
    await meetup.fetchCandidates(
      { city: "sf", domain: "friendship", kind: "ExtPublicEvent", audienceCeiling: "AudienceAdult18", publicTags: ["interest:hiking"], limit: 3 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 1_000_000,
        userAgent: "TestAgent/1.0",
        env: { MEETUP_OAUTH_ACCESS_TOKEN: "tok-sf" },
        fetchImpl: async (_input, init) => {
          capturedBody = JSON.parse(String(init?.body ?? "{}")) as typeof capturedBody;
          return jsonResponse({ data: { keywordSearch: { edges: [] } } });
        },
      },
    );
    expect(capturedBody.query).toContain("lat: $lat");
    expect(capturedBody.query).toContain("lon: $lon");
    expect(capturedBody.variables?.lat).toBeCloseTo(37.7749, 2);
    expect(capturedBody.variables?.lon).toBeCloseTo(-122.4194, 2);
  });

  test("ATS 8MB cap, Greenhouse ?content=true HTML-entity decoding, Lever allLocations/workplaceType, Ashby isRemote/secondaryLocations & EquityPercentage guard", async () => {
    const provider = new PublicAtsJobsProvider([
      { system: "greenhouse", slug: "stripe", companyName: "Stripe" },
      { system: "lever", slug: "plaid", companyName: "Plaid" },
      { system: "ashby", slug: "linear", companyName: "Linear" },
    ]);
    expect(provider.pacing.maxResponseBytes).toBe(8 * 1024 * 1024);

    const seenUrls: string[] = [];
    const padding = " ".repeat(600 * 1024); // > 512 KB to prove 8 MB cap works
    const res = await provider.fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: ["skill:typescript"], limit: 10 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 8 * 1024 * 1024,
        userAgent: "TestAgent/1.0",
        env: {},
        fetchImpl: async (input) => {
          const u = String(input);
          seenUrls.push(u);
          if (u.includes("boards-api.greenhouse.io")) {
            return new Response(
              JSON.stringify({
                jobs: [
                  {
                    id: 8138044,
                    title: "Staff TypeScript Engineer",
                    location: { name: "New York, NY" },
                    absolute_url: "https://job-boards.greenhouse.io/stripe/jobs/8138044",
                    content: "&lt;p&gt;Build &lt;strong&gt;TypeScript&lt;/strong&gt; APIs ($240k/yr).&lt;/p&gt;",
                  },
                ],
              }) + padding,
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u.includes("api.lever.co")) {
            return jsonResponse([
              {
                id: "lv-1",
                text: "Backend TypeScript Engineer",
                categories: { location: "San Francisco, CA", allLocations: ["San Francisco, CA", "New York, NY"] },
                workplaceType: "hybrid",
                hostedUrl: "https://jobs.lever.co/plaid/lv-1",
                descriptionPlain: "TypeScript distributed services.",
                salaryRange: { min: 180_000, max: 220_000, currency: "USD", interval: "per-year-salary" },
              },
              {
                id: "lv-2",
                text: "Frontend TypeScript Engineer",
                categories: { location: "New York, NY", allLocations: ["New York, NY"] },
                workplaceType: "remote",
                hostedUrl: "https://jobs.lever.co/plaid/lv-2",
                descriptionPlain: "TypeScript web services.",
                salaryRange: { min: 2_000, max: 3_000, currency: "USD", interval: "per-week-salary" },
              },
              {
                id: "lv-3",
                text: "Platform TypeScript Engineer",
                categories: { location: "New York, NY", allLocations: ["New York, NY"] },
                workplaceType: "remote",
                hostedUrl: "https://jobs.lever.co/plaid/lv-3",
                descriptionPlain: "TypeScript platform services.",
                salaryRange: { min: 4_000, max: 6_000, currency: "USD", interval: "per-bi-week-salary" },
              },
            ]);
          }
          return jsonResponse({
            jobs: [
              {
                id: "ash-1",
                title: "Product TypeScript Engineer",
                location: "San Francisco, CA",
                secondaryLocations: [{ location: "New York, NY" }],
                isRemote: true,
                workplaceType: "Remote",
                jobUrl: "https://jobs.ashbyhq.com/linear/ash-1",
                descriptionPlain: "TypeScript frontend and sync engine.",
                compensation: {
                  summaryComponents: [
                    { compensationType: "EquityPercentage", interval: "NONE", minValue: 0.5, maxValue: 1.5 },
                    { compensationType: "Salary", currencyCode: "USD", interval: "1Y", minValue: 180_000, maxValue: 240_000 },
                  ],
                },
              },
              {
                id: "ash-2",
                title: "TypeScript Infrastructure Engineer",
                location: "New York, NY",
                jobUrl: "https://jobs.ashbyhq.com/linear/ash-2",
                compensation: {
                  summaryComponents: [
                    { compensationType: "Salary", currencyCode: "USD", interval: "2 weeks", minValue: 5_000, maxValue: 5_000 },
                  ],
                },
              },
            ],
          });
        },
      },
    );

    expect(seenUrls[0]).toBe("https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=true");
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(6);
    const gh = res.candidates.find(c => c.id.includes("greenhouse"))!;
    expect(gh.url).toBe("https://job-boards.greenhouse.io/stripe/jobs/8138044");
    expect(gh.summary).toContain("Build TypeScript APIs");
    expect(gh.summary).not.toContain("<p>");
    expect(gh.summary).not.toContain("<strong>");
    const lv = res.candidates.find(c => c.id.includes("lv-1"))!;
    expect(lv.priceCents).toBe(Math.round((200_000 * 100) / 12));
    const lvWeek = res.candidates.find(c => c.id.includes("lv-2"))!;
    expect(lvWeek.priceCents).toBe(Math.round((2_500 * 100 * 52) / 12));
    const lvBiWeek = res.candidates.find(c => c.id.includes("lv-3"))!;
    expect(lvBiWeek.priceCents).toBe(Math.round((5_000 * 100 * 26) / 12));
    expect(res.candidates.find(c => c.id.endsWith(":ash-2"))?.priceCents).toBe(Math.round((5_000 * 100 * 26) / 12));
    const ash = res.candidates.find(c => c.id.endsWith(":ash-1"))!;
    // Must ignore EquityPercentage (0.5-1.5) and extract USD Salary ($210k/yr -> $17,500/mo)
    expect(ash.priceCents).toBe(Math.round((210_000 * 100) / 12));
  });

  test("Indeed MCP supports Streamable HTTP SSE + structuredContent + results/job_key/snippet + RPC error, and Adzuna prefers redirect_url", async () => {
    const provider = new IndeedMcpJobsProvider();
    const seenHeaders: Record<string, string>[] = [];
    const seenBodies: Record<string, unknown>[] = [];
    const sseRes = await provider.fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: ["skill:rust"], limit: 5 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
        userAgent: "TestAgent/1.0",
        env: { PLATFORM_ENV: "production", INDEED_MCP_URL: "https://mcp.indeed.com/claude/mcp", INDEED_MCP_TOKEN: "ind-tok" },
        fetchImpl: async (_input, init) => {
          seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          seenBodies.push(body);
          if (body.method === "initialize") {
            return new Response(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } })}\n\n`,
              { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-indeed-9" } },
            );
          }
          if (body.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                structuredContent: {
                  results: [
                    {
                      job_key: "jk_rust_77",
                      title: "Systems Rust Engineer",
                      company: "Northstar Infra",
                      snippet: "Low-latency Rust services in NYC.",
                      salary: "$200k - $240k",
                    },
                  ],
                },
              },
            })}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    );
    expect(sseRes.ok).toBe(true);
    expect(sseRes.candidates).toHaveLength(1);
    expect(sseRes.candidates[0]!.id).toBe("indeed-mcp:jk_rust_77");
    expect(sseRes.candidates[0]!.summary).toContain("Low-latency Rust services");
    expect(seenHeaders[0]!.accept).toBe("application/json, text/event-stream");
    expect(seenHeaders[2]!["mcp-session-id"]).toBe("sess-indeed-9");
    const callArgs = (seenBodies[2]!.params as { arguments?: Record<string, unknown> }).arguments;
    expect(callArgs?.location).toBe("New York City");
    expect(callArgs?.query).toBe("rust");

    // JSON-RPC error must return ok: false
    const errRes = await provider.fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: [], limit: 5 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
        userAgent: "TestAgent/1.0",
        env: { PLATFORM_ENV: "production", INDEED_MCP_URL: "https://mcp.indeed.com/claude/mcp" },
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
          if (body.method === "initialize") return jsonResponse({ jsonrpc: "2.0", id: 1, result: {} });
          return jsonResponse({ jsonrpc: "2.0", id: "search-1", error: { code: -32602, message: "Invalid params" } });
        },
      },
    );
    expect(errRes.ok).toBe(false);
    expect(errRes.errorReason).toBe("indeed_mcp_rpc_error");

    // Adzuna prefers redirect_url (passes validateExternalUrl even with tracking params) and extracts salary_min/salary_max
    const adzRes = await provider.fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: ["skill:python"], limit: 5 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
        userAgent: "TestAgent/1.0",
        env: { ADZUNA_APP_ID: "app1", ADZUNA_APP_KEY: "key1" },
        fetchImpl: async () => jsonResponse({
          results: [
            {
              id: "491234567",
              title: "Senior Python Engineer",
              company: { display_name: "River Systems" },
              description: "Build ML pipelines in NYC.",
              redirect_url: "https://www.adzuna.com/land/ad/491234567?se=abc12345678&utm_medium=api",
              salary_min: 180_000,
              salary_max: 220_000,
            },
          ],
        }),
      },
    );
    expect(adzRes.ok).toBe(true);
    expect(adzRes.candidates).toHaveLength(1);
    expect(adzRes.candidates[0]!.url).toBe("https://www.adzuna.com/land/ad/491234567?se=abc12345678&utm_medium=api");
    expect(validateExternalUrl(adzRes.candidates[0]!.url)).toBe(adzRes.candidates[0]!.url);
    expect(adzRes.candidates[0]!.priceCents).toBe(Math.round((200_000 * 100) / 12));
  });

  test("Partiful skips cancelled and postponed events even when they still have a future date and title", async () => {
    const page = (name: string, eventStatus: string) => {
      const event = { "@type": "Event", name, eventStatus, startDate: "2026-11-20T23:00:00Z" };
      return `<meta property="og:title" content="${name}"><script type="application/ld+json">${JSON.stringify(event)}</script>`;
    };
    const pages = new Map([
      ["https://partiful.com/e/artNight", page("Art Night", "https://schema.org/EventCancelled")],
      ["https://partiful.com/e/bookClub", page("Book Club", "EventPostponed")],
      ["https://partiful.com/e/openMic", page("Open Mic", "https://schema.org/EventScheduled")],
      ["https://partiful.com/e/games", '<meta property="og:title" content="Board Games">'],
    ]);
    const provider = new PartifulMemberEventsProvider({ submittedUrlsByCity: { nyc: [...pages.keys()] } });
    const res = await provider.fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: false,
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
        userAgent: "TestAgent/1.0",
        env: {},
        fetchImpl: async input => textResponse(pages.get(String(input)) ?? ""),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.title)).toEqual(["Open Mic", "Board Games"]);
  });

  test("Partiful skips a dead submitted URL instead of losing the live ones after it", async () => {
    const liveHtml = `<html><head><meta property="og:title" content="Rooftop Board Games"></head><body><script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Rooftop Board Games",
      description: "Board games on a roof in Brooklyn",
      startDate: "2026-11-20T23:00:00Z",
      location: { name: "Williamsburg Rooftop" },
    })}</script></body></html>`;
    const fetchImpl: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      if (url.includes("deletedEvent1")) return textResponse("not found", 404);
      if (url.includes("flakyEvent22")) throw new Error("socket reset");
      return textResponse(liveHtml);
    };
    const ctx = {
      clock: new SimClock(START_MS),
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      userAgent: "TestAgent/1.0",
      env: {},
      fetchImpl,
    };
    const query = {
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      publicTags: [],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 5,
    };
    const res = await new PartifulMemberEventsProvider({
      submittedUrlsByCity: {
        nyc: [
          "https://partiful.com/e/deletedEvent1",
          "https://partiful.com/e/flakyEvent22",
          "https://partiful.com/e/liveEvent333",
        ],
      },
    }).fetchCandidates(query, ctx);
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.url)).toEqual(["https://partiful.com/e/liveEvent333"]);

    // When every submitted URL fails, the failure is still reported, not hidden as an empty success.
    const allDead = await new PartifulMemberEventsProvider({
      submittedUrlsByCity: { nyc: ["https://partiful.com/e/deletedEvent1"] },
    }).fetchCandidates(query, ctx);
    expect(allDead.ok).toBe(false);
    expect(allDead.candidates).toEqual([]);
    expect(allDead.errorReason).toBe("partiful_http_404");
  });

  test("Indeed MCP falls back to the viewjob URL when the row URL is off the external allowlist", async () => {
    const provider = new IndeedMcpJobsProvider();
    const res = await provider.fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: [], limit: 5 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
        userAgent: "TestAgent/1.0",
        env: { PLATFORM_ENV: "production", INDEED_MCP_URL: "https://mcp.indeed.com/claude/mcp" },
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
          if (body.method === "initialize") return jsonResponse({ jsonrpc: "2.0", id: 1, result: {} });
          if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
          return jsonResponse({
            jsonrpc: "2.0",
            id: "search-1",
            result: {
              structuredContent: {
                results: [
                  {
                    job_key: "jk_employer_1",
                    title: "Operations Manager",
                    company: "Harbor Labs",
                    snippet: "Run operations in NYC.",
                    url: "https://careers.harborlabs.example/jobs/123",
                  },
                ],
              },
            },
          });
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.url).toBe("https://www.indeed.com/viewjob?jk=jk_employer_1");
    expect(validateExternalUrl(res.candidates[0]!.url)).toBe(res.candidates[0]!.url);
  });

  test("structured annual salaries below $30k still convert to monthly priceCents (Adzuna + YC)", async () => {
    const ctxBase = {
      clock: new SimClock(START_MS),
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      userAgent: "TestAgent/1.0",
    };
    const query = { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: [], limit: 5 } as const;

    // Adzuna salary_min/salary_max are annual dollars: $24k/yr is $2,000/mo, not $24,000/mo.
    const adzRes = await new IndeedMcpJobsProvider().fetchCandidates(query, {
      ...ctxBase,
      env: { ADZUNA_APP_ID: "app1", ADZUNA_APP_KEY: "key1" },
      fetchImpl: async () => jsonResponse({
        results: [
          {
            id: "491234568",
            title: "Part-Time Operations Associate",
            company: { display_name: "River Systems" },
            description: "Part-time operations role in NYC.",
            redirect_url: "https://www.adzuna.com/land/ad/491234568",
            salary_min: 24_000,
            salary_max: 24_000,
          },
        ],
      }),
    });
    expect(adzRes.ok).toBe(true);
    expect(adzRes.candidates[0]!.priceCents).toBe(200_000);

    // YC salaryMaxCents is annual cents: 2_400_000 ($24k/yr) is 200_000 cents/mo.
    const ycRes = await new YcCofounderAndStartupProvider().fetchCandidates(query, {
      ...ctxBase,
      env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999" },
      fetchImpl: async (input) => {
        if (String(input).includes("/cofounders")) return jsonResponse({ cofounders: [] });
        return jsonResponse({
          jobs: [{ id: "waas-24k", title: "Operations Associate", company: "ScaleUp", description: "NYC role", location: "NYC", salaryMaxCents: 2_400_000 }],
        });
      },
    });
    expect(ycRes.ok).toBe(true);
    expect(ycRes.candidates[0]!.priceCents).toBe(200_000);
  });

  test("Adzuna predicted salary (salary_is_predicted) is not presented as employer pay", async () => {
    const ctxBase = {
      clock: new SimClock(START_MS),
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      userAgent: "TestAgent/1.0",
    };
    const query = { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: [], limit: 5 } as const;
    const res = await new IndeedMcpJobsProvider().fetchCandidates(query, {
      ...ctxBase,
      env: { ADZUNA_APP_ID: "app1", ADZUNA_APP_KEY: "key1" },
      fetchImpl: async () => jsonResponse({
        results: [
          {
            id: "491234569",
            title: "Operations Associate",
            company: { display_name: "River Systems" },
            description: "Operations role in NYC.",
            redirect_url: "https://www.adzuna.com/land/ad/491234569",
            salary_min: 120_000,
            salary_max: 120_000,
            salary_is_predicted: "1",
          },
          {
            id: "491234570",
            title: "Operations Lead",
            company: { display_name: "River Systems" },
            description: "Operations role in NYC paying $60,000 per year.",
            redirect_url: "https://www.adzuna.com/land/ad/491234570",
            salary_min: 120_000,
            salary_max: 120_000,
            salary_is_predicted: "1",
          },
          {
            id: "491234571",
            title: "Operations Manager",
            company: { display_name: "River Systems" },
            description: "Operations role in NYC.",
            redirect_url: "https://www.adzuna.com/land/ad/491234571",
            salary_min: 120_000,
            salary_max: 120_000,
            salary_is_predicted: "0",
          },
        ],
      }),
    });
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(3);
    expect(res.candidates[0]!.priceCents).toBeUndefined();
    expect(res.candidates[1]!.priceCents).toBe(500_000);
    expect(res.candidates[2]!.priceCents).toBe(1_000_000);
  });

  test("Luma owned calendars skip a dead calendar id instead of losing the live calendars' events", async () => {
    const liveEntries = {
      entries: [
        {
          event: {
            api_id: "evt-live-1",
            name: "Rooftop Board Games",
            url: "https://lu.ma/rooftop-board-games",
            start_at: "2026-11-20T23:00:00Z",
            geo_address_info: { city: "New York", full_address: "Williamsburg, New York" },
          },
        },
      ],
    };
    const fetchImpl: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      if (url.includes("cal-deleted")) return jsonResponse({ error: "not found" }, 404);
      if (url.includes("cal-garbled")) return textResponse("<html>not json</html>");
      if (url.includes("cal-empty")) return jsonResponse({ entries: [] });
      return jsonResponse(liveEntries);
    };
    const ctx = {
      clock: new SimClock(START_MS),
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      userAgent: "TestAgent/1.0",
      env: { LUMA_API_KEY: "l-key", LUMA_CALENDAR_IDS: "cal-deleted,cal-garbled,cal-live" },
      fetchImpl,
    };
    const query = {
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      publicTags: [],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 5,
    };
    const res = await new LumaEventsProvider().fetchCandidates(query, ctx);
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.url)).toEqual(["https://lu.ma/rooftop-board-games"]);

    // When every configured calendar fails, the failure is still reported,
    // not hidden as an empty success.
    const allDead = await new LumaEventsProvider().fetchCandidates(query, {
      ...ctx,
      env: { LUMA_API_KEY: "l-key", LUMA_CALENDAR_IDS: "cal-deleted" },
    });
    expect(allDead.ok).toBe(false);
    expect(allDead.candidates).toEqual([]);
    expect(allDead.errorReason).toBe("luma_http_404");

    // A dead calendar before a live-but-empty one is still a successful
    // read, not the dead calendar's failure.
    const deadThenEmpty = await new LumaEventsProvider().fetchCandidates(query, {
      ...ctx,
      env: { LUMA_API_KEY: "l-key", LUMA_CALENDAR_IDS: "cal-deleted,cal-empty" },
    });
    expect(deadThenEmpty.ok).toBe(true);
    expect(deadThenEmpty.candidates).toEqual([]);
    expect(deadThenEmpty.status).toBe(200);

    // A dead calendar after a live one keeps the live events and a
    // success status, not the dead calendar's 404.
    const liveThenDead = await new LumaEventsProvider().fetchCandidates(query, {
      ...ctx,
      env: { LUMA_API_KEY: "l-key", LUMA_CALENDAR_IDS: "cal-live,cal-deleted" },
    });
    expect(liveThenDead.ok).toBe(true);
    expect(liveThenDead.candidates.map(c => c.url)).toEqual(["https://lu.ma/rooftop-board-games"]);
    expect(liveThenDead.status).toBe(200);
  });

  test("a transport throw in one Luma or Eventbrite sub-fetch keeps the other source's events", async () => {
    const query = {
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      publicTags: [],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 5,
    };
    const baseCtx = {
      clock: new SimClock(START_MS),
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      userAgent: "TestAgent/1.0",
    };
    const lumaOwned = {
      entries: [{
        event: {
          api_id: "evt-owned-1",
          name: "Rooftop Board Games",
          url: "https://lu.ma/rooftop-board-games",
          start_at: "2026-11-20T23:00:00Z",
          geo_address_info: { city: "New York", full_address: "Williamsburg, New York" },
        },
      }],
    };
    // Owned Luma events survive a public city fetch that throws, the same
    // way they survive a public HTTP error.
    const lumaRes = await new LumaEventsProvider().fetchCandidates(query, {
      ...baseCtx,
      env: { LUMA_API_KEY: "l-key", LUMA_PUBLIC_CITY_DISCOVERY: "1" },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v1/calendars/events/list")) return jsonResponse(lumaOwned);
        throw new Error("ECONNRESET");
      },
    });
    expect(lumaRes.ok).toBe(true);
    expect(lumaRes.candidates.map(c => c.url)).toEqual(["https://lu.ma/rooftop-board-games"]);

    // Mirror: an owned Luma calendar fetch that throws still falls back
    // to public discovery, like an owned HTTP error does.
    let lumaPublicCalled = false;
    const lumaFallback = await new LumaEventsProvider().fetchCandidates(query, {
      ...baseCtx,
      env: { LUMA_API_KEY: "l-key", LUMA_PUBLIC_CITY_DISCOVERY: "1" },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v1/calendars/events/list")) throw new Error("ECONNRESET");
        lumaPublicCalled = true;
        return textResponse(
          `<html><script type="application/ld+json">${JSON.stringify({
            "@type": "Event",
            name: "NYC Founder Walk & Espresso",
            description: "Morning West Village walk for builders",
            url: "https://lu.ma/nyc-founder-walk",
            startDate: "2026-11-23T14:00:00Z",
            location: { name: "Washington Square Arch" },
          })}</script></html>`,
        );
      },
    });
    expect(lumaPublicCalled).toBe(true);
    expect(lumaFallback.ok).toBe(true);
    expect(lumaFallback.candidates.map(c => c.url)).toEqual(["https://lu.ma/nyc-founder-walk"]);

    const ebOwned = {
      events: [{
        id: "eb-owned-1",
        name: { text: "Brooklyn Ceramic Wheel Night" },
        description: { text: "Beginner-friendly pottery class" },
        url: "https://www.eventbrite.com/e/brooklyn-ceramic-night-8844",
        start: { utc: "2026-11-24T23:00:00Z" },
        venue: { name: "Bedford Clay Studio", address: { city: "New York" } },
      }],
    };
    const ebPublicHtml = `<html><script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Brooklyn Ceramic Wheel Night",
      description: "Beginner-friendly pottery class in Williamsburg",
      url: "https://www.eventbrite.com/e/brooklyn-ceramic-night-8844",
      startDate: "2026-11-24T23:00:00Z",
      location: { name: "Bedford Clay Studio" },
    })}</script></html>`;
    const ebEnv = {
      EVENTBRITE_API_TOKEN: "eb-tok",
      EVENTBRITE_ORG_ID: "org-99",
      EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1",
    };
    // Owned Eventbrite events survive a public city fetch that throws.
    const ebOwnedSurvives = await new EventbriteEventsProvider().fetchCandidates(query, {
      ...baseCtx,
      env: ebEnv,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v3/organizations/org-99/events/")) return jsonResponse(ebOwned);
        throw new Error("timeout");
      },
    });
    expect(ebOwnedSurvives.ok).toBe(true);
    expect(ebOwnedSurvives.candidates.map(c => c.url)).toEqual([
      "https://www.eventbrite.com/e/brooklyn-ceramic-night-8844",
    ]);

    // An owned fetch that throws, or returns garbled JSON, still falls
    // back to public discovery, like an owned HTTP error does.
    for (const ownedFailure of ["throw", "garbled"] as const) {
      let publicCalled = false;
      const ebFallback = await new EventbriteEventsProvider().fetchCandidates(query, {
        ...baseCtx,
        env: ebEnv,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("/v3/organizations/org-99/events/")) {
            if (ownedFailure === "throw") throw new Error("ECONNRESET");
            return textResponse("<html>not json</html>");
          }
          publicCalled = true;
          return textResponse(ebPublicHtml);
        },
      });
      expect(publicCalled).toBe(true);
      expect(ebFallback.ok).toBe(true);
      expect(ebFallback.candidates.map(c => c.url)).toEqual([
        "https://www.eventbrite.com/e/brooklyn-ceramic-night-8844",
      ]);
    }
  });


    test("MunicipalOpenDataProvider does not mark plural alcohol rows as vetted all-ages", () => {
      const rows = [
        { event_id: "nyc-plural-1", event_name: "Cocktails in Bryant Park", description: "An evening of cocktails on the lawn.", location: "Bryant Park", start_time: "2026-11-20T20:00:00Z" },
        { event_id: "nyc-plural-2", event_name: "Breweries of Brooklyn Tour", description: "Guided walk between local breweries.", location: "Williamsburg", start_time: "2026-11-21T18:00:00Z" },
        { event_id: "nyc-plural-3", event_name: "Sketch class in the Park", description: "Sketching for all ages.", location: "Bryant Park", start_time: "2026-11-20T15:00:00Z" },
      ];
      const parsed = parseMunicipalOpenDataRows(rows, "nyc", START_MS, 10);
      expect(parsed.length).toBe(3);
      expect(parsed[0]!.vettedAllAges).toBe(false);
      expect(parsed[1]!.vettedAllAges).toBe(false);
      expect(parsed[2]!.vettedAllAges).toBe(true);
    });
});
