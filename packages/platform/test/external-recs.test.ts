import { describe, expect, test } from "vitest";
import {
  getCity,
  screenExternalRecommendation,
  SimClock,
  validateExternalUrl,
  type City,
  type ExternalRecKind,
  type ExternalRecProviderId,
} from "@thenetwork/core";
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
  createCareerExternalProviders,
  filterExcludedEmployers,
  normalizeVerifiedPartifulUrl,
  parseEventbriteCityJsonLd,
  parseLumaPublicCityHtml,
  parseMunicipalOpenDataRows,
  singlesEventPassesRedLines,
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
import { getCityPack } from "../../../apps/marketing/src/city-registry.ts";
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

describe("external-recs: minor safety, screening, and caching", () => {
  test("minors (age 15) receive ONLY vetted all-ages ExtPublicMunicipalEvent and zero adult/Exchange/Career/Dating recs", async () => {
    const clock = new SimClock(START_MS);
    const sim = new SimulatedExternalProvider({ includeAdversarial: true });
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [sim, new LocalExchangeDeepLinkProvider(), ...createCareerExternalProviders()],
      allowLiveNetwork: false,
    });

    const muni = await composite.query({
      appId: "friends",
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

    const blockedKinds: Array<{ appId: "ntwrk" | "slop" | "peon" | "friends"; domain: "friendship" | "dating" | "business" | "exchange"; kind: ExternalRecKind }> = [
      { appId: "friends", domain: "friendship", kind: "ExtPublicEvent" },
      { appId: "ntwrk", domain: "exchange", kind: "ExtClassifiedExchange" },
      { appId: "peon", domain: "business", kind: "ExtJobOrGig" },
      { appId: "slop", domain: "dating", kind: "ExtDatingSingles" },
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
      env: { PLATFORM_ENV: "dev", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4900" },
    });

    const callerA = await composite.query({
      appId: "peon",
      city: "nyc",
      domain: "business",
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

    const callerB = await composite.query({
      appId: "peon",
      city: "nyc",
      domain: "business",
      kind: "ExtJobOrGig",
      memberAge: 29,
      candidateTags: ["skill:typescript"],
    });
    expect(callerB.cacheHit).toBe(true);
    expect(callerB.items.map((i) => i.venue)).toContain("Acme Secret Corp");
    expect(seenUrls).toHaveLength(1);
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
      composite.query({ appId: "peon", city: "nyc", domain: "business", kind: "ExtJobOrGig", memberAge: 30, candidateTags: [] }),
      composite.query({ appId: "peon", city: "nyc", domain: "business", kind: "ExtJobOrGig", memberAge: 32, candidateTags: [] }),
      composite.query({ appId: "peon", city: "nyc", domain: "business", kind: "ExtJobOrGig", memberAge: 27, candidateTags: [] }),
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
      appId: "friends",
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
      appId: "friends",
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
      appId: "friends",
      city: "sf",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
    });
    expect(whileOpen.staleServed).toBe(true);
    expect(sim.fetchCalls).toBe(2);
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
                    venue: { name: "McNally Jackson Cafe" },
                  },
                },
              }],
            },
          },
        });
      }
      if (url.includes("/v1/calendar/list-events")) {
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
          events: [{
            id: "eb-org-1",
            name: { text: "Chicago Singles Coffee Social" },
            description: { text: "Daytime coffee chat for local singles" },
            url: "https://www.eventbrite.com/e/chicago-singles-coffee-12345",
            start: { utc: "2026-11-22T17:00:00Z" },
            venue: { name: "West Loop Cafe", address: { city: "Chicago" } },
          }],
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
    expect(meetupRes.candidates).toHaveLength(1);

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
    const ebOrg = await new EventbriteEventsProvider().fetchCandidates(
      { city: "chicago", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(ebOrg.ok).toBe(true);
    expect(ebOrg.candidates).toHaveLength(1);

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
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(atsRes.candidates).toHaveLength(2);
    expect(atsRes.candidates[0]!.url).toBe("https://boards.greenhouse.io/harborlabs/jobs/901");
    expect(atsRes.candidates[1]!.url).toBe("https://jobs.ashbyhq.com/ramp/ash-77");
    expect(atsRes.candidates[1]!.summary).toContain("$210k - $250k + equity");

    // IndeedMcpJobsProvider Adzuna fallback
    const adzunaRes = await new IndeedMcpJobsProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: ["skill:operations"], audienceCeiling: "AudienceAdult18", limit: 5 },
      { ...ctx, env: { ADZUNA_APP_ID: "app1", ADZUNA_APP_KEY: "key1" } },
    );
    expect(adzunaRes.ok).toBe(true);
    expect(adzunaRes.candidates).toHaveLength(1);
    expect(adzunaRes.candidates[0]!.url).toBe("https://www.adzuna.com/details/adz555");

    // TaskRabbit + Thumbtack twin-configurable local gig provider
    const localGigs = await new TaskRabbitThumbtackGigProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      { ...ctx, env: { PLATFORM_ENV: "dev", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4900" } },
    );
    expect(localGigs.ok).toBe(true);
    expect(localGigs.candidates).toHaveLength(2);
    expect(localGigs.candidates.every(c => validateExternalUrl(c.url) !== null)).toBe(true);

    const singlesRes = await new SinglesCuratedEventsProvider({ backingProviders: [new EventbriteEventsProvider()] }).fetchCandidates(
      { city: "chicago", domain: "dating", kind: "ExtDatingSingles", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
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
      if (url.includes("/v1/calendar/list-events")) {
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
      appId: "friends",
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
        appId: "friends",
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

describe("local exchange parser & marketing supply-gap bridge", () => {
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
      expect(childcareRefused.boundary?.objectiveId).toBe("parent_friends");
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

  test("marketing city-registry aligns with core externalSlugs", async () => {
    const cities: City[] = ["nyc", "sf", "la", "chicago", "miami"];
    for (const code of cities) {
      const core = getCity(code);
      const pack = getCityPack(code);
      expect(pack).toBeDefined();
      expect(pack!.vendors.craigslistSubdomain).toBe(core?.externalSlugs?.craigslist);
      expect(pack!.discovery.lumaUrl).toBe(`https://lu.ma/${core?.externalSlugs?.luma}`);
      expect(pack!.discovery.eventbriteUrl).toBe(`https://www.eventbrite.com/d/${core?.externalSlugs?.eventbrite}/events/`);
    }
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
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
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
