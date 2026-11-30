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
  ApolloOrgProvider,
  CompositeExternalRecProvider,
  CraigslistProvider,
  EventbriteEventsProvider,
  HnHiringProvider,
  LinkedInJobsProvider,
  LumaEventsProvider,
  MeetupEventsProvider,
  MunicipalOpenDataProvider,
  PartifulMemberEventsProvider,
  PublicAtsJobsProvider,
  SAFE_CRAIGSLIST_CATEGORIES,
  SimulatedExternalProvider,
  SinglesCuratedEventsProvider,
  createCareerExternalProviders,
  filterExcludedEmployers,
  normalizeVerifiedPartifulUrl,
  parseCraigslistRssOrHtml,
  parseMunicipalOpenDataRows,
  singlesEventPassesRedLines,
  type ExternalRecFetchFn,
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
import { NullNetworkCoreBridge } from "../../../apps/marketing/src/network-bridge.ts";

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
  test("minors (age 15) receive ONLY vetted all-ages ExtPublicMunicipalEvent and zero adult/Craigslist/LinkedIn/Dating recs", async () => {
    const clock = new SimClock(START_MS);
    const sim = new SimulatedExternalProvider({ includeAdversarial: true });
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [sim, new CraigslistProvider(), ...createCareerExternalProviders()],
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

  test("zero PII egress: excludedEmployers, phone, email, name never leave process; excludedEmployers filtered locally per caller", async () => {
    const clock = new SimClock(START_MS);
    const seenUrls: string[] = [];
    const seenBodies: string[] = [];
    const fetchMock: ExternalRecFetchFn = async (input, init) => {
      seenUrls.push(String(input));
      if (typeof init?.body === "string") seenBodies.push(init.body);
      if (String(input).includes("api.linkedin.com")) {
        return jsonResponse({
          elements: [
            { id: "101", title: "Staff Engineer", companyName: "Acme Secret Corp", description: "Distributed systems in NYC" },
            { id: "102", title: "Backend Engineer", companyName: "Harbor Labs", description: "TypeScript and Postgres in NYC" },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [new LinkedInJobsProvider()],
      fetchImpl: fetchMock,
      allowLiveNetwork: true,
      env: { LINKEDIN_JOBS_PARTNER_TOKEN: "test-token" },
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

describe("external-recs: provider parsers and red-line filters", () => {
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

  test("CraigslistProvider parses RSS XML and refuses blocked/adult categories", async () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rdf:RDF>
        <item>
          <title><![CDATA[Commuter Bike 54cm — $350]]></title>
          <link>https://newyork.craigslist.org/brk/bik/d/commuter-bike/778899.html</link>
          <description><![CDATA[Clean aluminum commuter bike in Brooklyn.]]></description>
        </item>
      </rdf:RDF>`;
    const parsed = parseCraigslistRssOrHtml(rss, "nyc", "newyork", SAFE_CRAIGSLIST_CATEGORIES.items_bikes!, [], 10);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.priceCents).toBe(35_000);
    expect(parsed[0]!.url).toContain("newyork.craigslist.org");

    const clock = new SimClock(START_MS);
    const cl = new CraigslistProvider();
    const blocked = await cl.fetchCandidates(
      {
        city: "nyc",
        domain: "exchange",
        kind: "ExtClassifiedExchange",
        publicTags: [],
        category: "cas",
        audienceCeiling: "AudienceAdult18",
        limit: 5,
      },
      {
        clock,
        allowLiveNetwork: true,
        fetchImpl: async () => textResponse(rss),
        timeoutMs: 3000,
        maxResponseBytes: 64_000,
        userAgent: "test",
        env: {},
      },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.errorReason).toBe("craigslist_category_blocked");
    expect(blocked.candidates).toHaveLength(0);
  });

  test("Meetup, Luma, Eventbrite, Partiful, SinglesCurated, PublicATS, and ApolloOrg providers work cleanly with mocked fetch", async () => {
    const clock = new SimClock(START_MS);
    const fetchMock: ExternalRecFetchFn = async (input) => {
      const url = String(input);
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
      if (url.includes("lu.ma") || url.includes("luma.com")) {
        return jsonResponse({
          entries: [{
            event: {
              api_id: "evt-luma-1",
              name: "SF Builders Tea Meetup",
              description: "Quiet morning tea and demos",
              url: "https://lu.ma/sf-builders-tea",
              start_at: "2026-11-22T16:00:00Z",
              geo_address_info: { full_address: "Asha Tea House" },
            },
          }],
        });
      }
      if (url.includes("eventbrite")) {
        return jsonResponse({
          events: [{
            id: "eb-12345",
            name: { text: "Chicago Singles Coffee Social" },
            description: { text: "Daytime coffee chat for local singles" },
            url: "https://www.eventbrite.com/e/chicago-singles-coffee-12345",
            start: { utc: "2026-11-22T17:00:00Z" },
            venue: { name: "West Loop Cafe" },
          }],
        });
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
      if (url.includes("api.apollo.io")) {
        return jsonResponse({
          organizations: [
            {
              id: "org1",
              name: "Harbor Labs",
              industry: "Software",
              short_description: "Developer infrastructure company in NYC",
              linkedin_url: "https://www.linkedin.com/company/harbor-labs",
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
        APOLLO_API_KEY: "a-key",
      },
    };

    const meetupRes = await new MeetupEventsProvider().fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(meetupRes.ok).toBe(true);
    expect(meetupRes.candidates).toHaveLength(1);

    const lumaRes = await new LumaEventsProvider().fetchCandidates(
      { city: "sf", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(lumaRes.ok).toBe(true);
    expect(lumaRes.candidates).toHaveLength(1);

    const ebRes = await new EventbriteEventsProvider().fetchCandidates(
      { city: "chicago", domain: "friendship", kind: "ExtPublicEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(ebRes.ok).toBe(true);
    expect(ebRes.candidates).toHaveLength(1);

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

    const atsRes = await new PublicAtsJobsProvider([{ system: "greenhouse", slug: "harborlabs", companyName: "Harbor Labs" }]).fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(atsRes.candidates).toHaveLength(1);
    expect(atsRes.candidates[0]!.url).toBe("https://boards.greenhouse.io/harborlabs/jobs/901");

    const apolloRes = await new ApolloOrgProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(apolloRes.candidates).toHaveLength(1);
    expect(apolloRes.candidates[0]!.url).toBe("https://www.linkedin.com/company/harbor-labs");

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

  test("marketing city-registry aligns with core externalSlugs and NullNetworkCoreBridge enforces k>=5 supply gap gates", async () => {
    const cities: City[] = ["nyc", "sf", "la", "chicago", "miami"];
    for (const code of cities) {
      const core = getCity(code);
      const pack = getCityPack(code);
      expect(pack).toBeDefined();
      expect(pack!.vendors.craigslistSubdomain).toBe(core?.externalSlugs?.craigslist);
      expect(pack!.discovery.lumaUrl).toBe(`https://lu.ma/${core?.externalSlugs?.luma}`);
      expect(pack!.discovery.eventbriteUrl).toBe(`https://www.eventbrite.com/d/${core?.externalSlugs?.eventbrite}/events/`);
    }

    const bridge = new NullNetworkCoreBridge(new SimClock(START_MS));
    const smallPocket = await bridge.reportSupplyGapPocket({
      appId: "peon",
      city: "nyc",
      domain: "business",
      tag: "skill:rust",
      distinctAdultMembers: 4,
      shownCount: 20,
      engagedCount: 8,
      externalCtr: 0.4,
      inNetworkMatchRate: 0.1,
    });
    expect(smallPocket.accepted).toBe(false);
    expect(smallPocket.reason).toBe("k_anonymity_below_5");

    const validPocket = await bridge.reportSupplyGapPocket({
      appId: "peon",
      city: "nyc",
      domain: "business",
      tag: "skill:rust",
      distinctAdultMembers: 10,
      shownCount: 40,
      engagedCount: 12,
      externalCtr: 0.3,
      inNetworkMatchRate: 0.1,
    });
    expect(validPocket.accepted).toBe(true);
    expect(validPocket.throttled).toBe(false);
  });

  test("Wave 5 security regressions: validateExternalUrl, venue contact leak, AMBER HITL fail-closed, redirect error, and streaming cap", async () => {
    expect(validateExternalUrl("https://evil.com@www.meetup.com/x")).toBeNull();
    expect(validateExternalUrl("https://user:pass@lu.ma/evt")).toBeNull();
    expect(validateExternalUrl("https://bit.ly/abc")).toBeNull();
    expect(validateExternalUrl("https://1.2.3.4/events")).toBeNull();
    expect(validateExternalUrl("https://www.meetup.com/a/../secret")).toBeNull();
    expect(validateExternalUrl("https://lu.ma/evt?email=bob@example.com")).toBeNull();
    expect(validateExternalUrl("https://lu.ma/evt?call=212-555-0199")).toBeNull();
    expect(validateExternalUrl("https://lu.ma/evt#2125550199")).toBeNull();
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

    const seenInits: Array<RequestInit | undefined> = [];
    const clRss = `<rdf:RDF><item><title><![CDATA[Commuter Bike $350]]></title><link>https://newyork.craigslist.org/brk/bik/d/bike/778899.html</link><description><![CDATA[Clean bike in Brooklyn.]]></description></item></rdf:RDF>`;
    const fetchMock: ExternalRecFetchFn = async (_url, init) => {
      seenInits.push(init);
      return textResponse(clRss);
    };

    const failClosedComposite = new CompositeExternalRecProvider({
      clock,
      providers: [new CraigslistProvider()],
      fetchImpl: fetchMock,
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
    expect(seenInits).toHaveLength(0);

    const optInComposite = new CompositeExternalRecProvider({
      clock,
      providers: [new CraigslistProvider()],
      fetchImpl: fetchMock,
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
    expect(seenInits[0]?.redirect).toBe("error");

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
  });
});
