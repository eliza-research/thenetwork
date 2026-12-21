import { describe, expect, test } from "vitest";
import { validateExternalUrl, type Clock, type SanitizedExternalQuery } from "@thenetwork/core";
import {
  CompositeExternalRecProvider,
  createCareerExternalProviders,
  GithubPublicTalentProvider,
  HnSeekingWorkProvider,
  isSinglesEventCandidate,
  LocalExchangeDeepLinkProvider,
  RentAHumanBountiesProvider,
  SinglesCuratedEventsProvider,
  TaskRabbitThumbtackGigProvider,
  UpworkGigProvider,
  YcCofounderAndStartupProvider,
  type ExternalRecFetchContext,
  type ExternalRecProvider,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 5, 16, 0, 0);
const fixedClock: Clock = { now: () => NOW };

function makeCtx(
  fetchImpl?: typeof fetch,
  env: Record<string, string | undefined> = {},
): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999", ...env },
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 256 * 1024,
    allowLiveNetwork: false,
    ...(fetchImpl ? { fetchImpl } : {}),
  };
}

function makeQuery(overrides: Partial<SanitizedExternalQuery> = {}): SanitizedExternalQuery {
  return {
    city: "nyc",
    domain: "career",
    kind: "ExtJobOrGig",
    audienceCeiling: "AudienceAdult18",
    publicTags: ["react", "typescript"],
    limit: 6,
    ...overrides,
  };
}

describe("SinglesCuratedEventsProvider strict singles filter", () => {
  test("filters out generic tech/running meetups and retains real singles events only", async () => {
    expect(isSinglesEventCandidate({ title: "NYC Singles Speed Dating Night", summary: "Meet singles in SoHo", tags: [] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "NYC React & TypeScript Builders Meetup", summary: "Lightning talks", tags: ["tech"] })).toBe(false);

    const backing: ExternalRecProvider = {
      id: "luma",
      supportedDomains: ["love", "friendship"],
      supportedKinds: ["ExtLoveSingles", "ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "official_api_opt_in",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 60,
        cityLimitPerHour: 15,
        burst: 2,
        maxConcurrency: 2,
        maxResponseBytes: 256 * 1024,
        timeoutMs: 5_000,
      },
      isConfigured: () => true,
      async fetchCandidates() {
        return {
          ok: true,
          provider: "luma",
          status: 200,
          candidates: [
            {
              id: "luma:tech-1",
              provider: "luma",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "AI Founders Demo Day",
              summary: "Demo your LLM apps in SoHo",
              url: "https://lu.ma/ai-demo-day",
              tags: ["ai", "startups"],
              vettedAllAges: false,
            },
            {
              id: "luma:singles-1",
              provider: "luma",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "Williamsburg Singles Mixer & Pitch-a-Friend",
              summary: "Curated singles night for 20s and 30s",
              url: "https://lu.ma/wburg-singles",
              tags: ["singles"],
              vettedAllAges: false,
            },
          ],
        };
      },
    };

    const provider = new SinglesCuratedEventsProvider({ backingProviders: [backing] });
    const res = await provider.fetchCandidates(
      makeQuery({ domain: "love", kind: "ExtLoveSingles" }),
      makeCtx(),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.title).toContain("Singles Mixer");
    expect(res.candidates[0]!.kind).toBe("ExtLoveSingles");

    // Minors always receive empty results.
    const minorRes = await provider.fetchCandidates(
      makeQuery({ domain: "love", kind: "ExtLoveSingles", audienceCeiling: "AudienceAllAges" }),
      makeCtx(),
    );
    expect(minorRes.candidates).toEqual([]);
  });
});

describe("LocalExchangeDeepLinkProvider gigs & earning categories", () => {
  test("emits strictly allowlisted read-only Craigslist ggg/crg/cpg + Upwork + Contra deep-links (adults only)", async () => {
    const provider = new LocalExchangeDeepLinkProvider();
    for (const [cat, expectedClCode] of [
      ["gigs", "ggg"],
      ["earning", "ggg"],
      ["freelance", "ggg"],
      ["gigs_creative", "crg"],
      ["gigs_computer", "cpg"],
      ["gigs_event", "evg"],
    ] as const) {
      const res = await provider.fetchCandidates(
        makeQuery({ domain: "exchange", kind: "ExtClassifiedExchange", category: cat, publicTags: ["portraits"] }),
        makeCtx(),
      );
      expect(res.ok).toBe(true);
      expect(res.candidates.length).toBe(3);
      expect(res.candidates[0]!.url).toContain(`newyork.craigslist.org/search/${expectedClCode}`);
      expect(res.candidates.some(c => c.url.includes("upwork.com/nx/search/jobs/"))).toBe(true);
      expect(res.candidates.some(c => c.url.includes("contra.com/discover/projects"))).toBe(true);
      for (const c of res.candidates) {
        expect(validateExternalUrl(c.url)).not.toBeNull();
      }
    }

    // Minors are strictly refused.
    const minorRes = await provider.fetchCandidates(
      makeQuery({ domain: "exchange", kind: "ExtClassifiedExchange", category: "gigs", audienceCeiling: "AudienceAllAges" }),
      makeCtx(),
    );
    expect(minorRes.ok).toBe(false);
    expect(minorRes.candidates).toEqual([]);
  });
});

describe("5 new adult-only OON career/gig/cofounder/talent providers", () => {
  test("createCareerExternalProviders registers all 9 providers", () => {
    const ids = createCareerExternalProviders().map(p => p.id);
    expect(ids).toEqual(expect.arrayContaining([
      "public_ats",
      "indeed_mcp",
      "hn_hiring",
      "hn_seeking",
      "taskrabbit_thumbtack",
      "rentahuman",
      "upwork",
      "yc_cofounder",
      "github_talent",
    ]));
  });

  test("RentAHumanBountiesProvider fetches MCP bounties, strips inline contacts, validates URL, blocks minors", async () => {
    const provider = new RentAHumanBountiesProvider();
    const fetchMock: typeof fetch = async (input) => {
      expect(String(input)).toBe("http://127.0.0.1:4999/ops/rentahuman/api/mcp");
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: "bounties-1",
        result: {
          bounties: [
            {
              id: "bnty-42",
              title: "Weekend Event Photographer",
              description: "Shoot portraits in Brooklyn. Email secret@example.com or 212-555-0199",
              location: "New York, NY",
              budgetCents: 55_000,
            },
          ],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const res = await provider.fetchCandidates(makeQuery({ publicTags: ["photography"] }), makeCtx(fetchMock));
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    const c = res.candidates[0]!;
    expect(c.url).toBe("https://rentahuman.ai/bounties/bnty-42");
    expect(validateExternalUrl(c.url)).toBe(c.url);
    expect(c.priceCents).toBe(55_000);
    expect(c.summary).not.toContain("secret@example.com");
    expect(c.summary).not.toContain("212-555-0199");

    const minorRes = await provider.fetchCandidates(makeQuery({ audienceCeiling: "AudienceAllAges" }), makeCtx(fetchMock));
    expect(minorRes.candidates).toEqual([]);
  });

  test("UpworkGigProvider fetches freelance jobs, strips contacts, and detects CAPTCHA blocks", async () => {
    const provider = new UpworkGigProvider();
    const fetchMock: typeof fetch = async (input) => {
      expect(String(input)).toContain("http://127.0.0.1:4999/exchange/upwork/jobs");
      return new Response(JSON.stringify({
        jobs: [
          {
            id: "upw_101",
            title: "Build React Landing Page",
            description: "Need fast TypeScript work. DM @badhandle or call 415-555-0111.",
            clientName: "Acme Labs",
            budgetCents: 75_000,
          },
        ],
      }), { status: 200 });
    };

    const res = await provider.fetchCandidates(makeQuery(), makeCtx(fetchMock));
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.url).toBe("https://www.upwork.com/jobs/upw_101");
    expect(validateExternalUrl(res.candidates[0]!.url)).toBe("https://www.upwork.com/jobs/upw_101");
    expect(res.candidates[0]!.summary).not.toContain("415-555-0111");

    const captchaMock: typeof fetch = async () => new Response("Just a moment... cf-chl-opt captcha", { status: 403 });
    const blocked = await provider.fetchCandidates(makeQuery(), makeCtx(captchaMock));
    expect(blocked.ok).toBe(false);
    expect(blocked.captchaOrBlockDetected).toBe(true);
  });

  test("YcCofounderAndStartupProvider fetches cofounders and Work at a Startup jobs with allowlisted URLs", async () => {
    const provider = new YcCofounderAndStartupProvider();
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cofounders")) {
        return new Response(JSON.stringify({
          cofounders: [
            { id: "cf-1", title: "Technical Co-Founder for DevTools", summary: "Building distributed builds in NYC", location: "NYC" },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        jobs: [
          { id: "waas-9", title: "Founding React Engineer", company: "OrbitAI", description: "Remote friendly $180k", location: "Remote" },
        ],
      }), { status: 200 });
    };

    const res = await provider.fetchCandidates(makeQuery(), makeCtx(fetchMock));
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(2);
    expect(res.candidates[0]!.url).toBe("https://www.ycombinator.com/cofounder-matching");
    expect(res.candidates[1]!.url).toBe("https://www.workatastartup.com/jobs/waas-9");
    for (const c of res.candidates) {
      expect(validateExternalUrl(c.url)).toBe(c.url);
    }
  });

  test("GithubPublicTalentProvider omits invalid is:hireable, hydrates /users/{login} to enforce hireable opt-in, and strips PII", async () => {
    const provider = new GithubPublicTalentProvider();
    const seenUrls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("/search/users")) {
        expect(url).not.toContain("is%3Ahireable");
        expect(url).not.toContain("is:hireable");
        // Real GitHub /search/users returns summary records without hireable/bio/name/location.
        return new Response(JSON.stringify({
          items: [{ login: "janedev" }, { login: "notopen" }],
        }), { status: 200 });
      }
      if (url.endsWith("/users/janedev")) {
        return new Response(JSON.stringify({
          login: "janedev",
          name: "Jane Dev",
          bio: "Staff React & TS engineer. jane@private.io",
          company: "OpenLab",
          location: "New York",
          hireable: true,
        }), { status: 200 });
      }
      if (url.endsWith("/users/notopen")) {
        return new Response(JSON.stringify({
          login: "notopen",
          name: "Closed Dev",
          bio: "Not looking",
          hireable: false,
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const res = await provider.fetchCandidates(makeQuery(), makeCtx(fetchMock));
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.url).toBe("https://github.com/janedev");
    expect(validateExternalUrl(res.candidates[0]!.url)).toBe("https://github.com/janedev");
    expect(res.candidates[0]!.summary).toContain("Staff React & TS engineer");
    expect(res.candidates[0]!.summary).not.toContain("jane@private.io");
    expect(seenUrls.some(u => u.endsWith("/users/notopen"))).toBe(true);
    // Auth/settings GitHub paths remain blocked by allowlist.
    expect(validateExternalUrl("https://github.com/settings/profile")).toBeNull();
    expect(validateExternalUrl("https://github.com/login")).toBeNull();
  });

  test("HnSeekingWorkProvider fetches 'Who wants to be hired?' talent and strips contacts", async () => {
    const provider = new HnSeekingWorkProvider();
    const fetchMock: typeof fetch = async (input) => {
      expect(String(input)).toContain("Who+wants+to+be+hired");
      return new Response(JSON.stringify({
        hits: [
          {
            objectID: "42009911",
            story_title: "Ask HN: Who wants to be hired? (December 2026)",
            created_at_i: Math.floor((NOW - 3_600_000) / 1000),
            comment_text: "Location: NYC | Remote: Yes | Technologies: React, TypeScript | Email: candidate@hidden.com",
          },
          {
            objectID: "42009912",
            story_title: "Show HN: Unrelated Thread",
            created_at_i: Math.floor((NOW - 3_600_000) / 1000),
            comment_text: "Random comment",
          },
        ],
      }), { status: 200 });
    };

    const res = await provider.fetchCandidates(makeQuery(), makeCtx(fetchMock));
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.url).toBe("https://news.ycombinator.com/item?id=42009911");
    expect(validateExternalUrl(res.candidates[0]!.url)).toBe("https://news.ycombinator.com/item?id=42009911");
    expect(res.candidates[0]!.summary).not.toContain("candidate@hidden.com");
  });

  test("CompositeExternalRecProvider enforces excludedEmployers and minor age gates across new providers", async () => {
    const clock = fixedClock;
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/exchange/upwork/jobs")) {
        return new Response(JSON.stringify({
          jobs: [
            { id: "j1", title: "React Contract", clientName: "CurrentCorp", description: "React frontend work", budgetCents: 90_000 },
            { id: "j2", title: "TypeScript Contract", clientName: "FreshCo", description: "TypeScript API work", budgetCents: 95_000 },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ jobs: [], cofounders: [], bounties: [], items: [], hits: [] }), { status: 200 });
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [new UpworkGigProvider()],
      env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999" },
      fetchImpl: fetchMock,
      allowLiveNetwork: true,
    });

    const adult = await composite.query({
      appId: "career",
      memberAge: 28,
      city: "nyc",
      domain: "career",
      kind: "ExtJobOrGig",
      candidateTags: ["react", "typescript"],
      excludedEmployers: ["CurrentCorp"],
      limit: 5,
    });
    expect(adult.items.map(i => i.title)).toEqual(["TypeScript Contract — FreshCo"]);

    const minor = await composite.query({
      appId: "career",
      memberAge: 16,
      city: "nyc",
      domain: "career",
      kind: "ExtJobOrGig",
      candidateTags: ["react"],
      limit: 5,
    });
    expect(minor.items).toEqual([]);
  });

  test("RentAHuman uses RENTAHUMAN_API_KEY + X-API-Key + /api/bounties; Upwork supports POST /graphql; YC converts annual salaryMaxCents; HN does 2-step story_ lookup", async () => {
    // 1. RentAHuman REST /api/bounties + X-API-Key from RENTAHUMAN_API_KEY
    const rah = new RentAHumanBountiesProvider();
    let rahUrl = "";
    let rahHeaders: Record<string, string> = {};
    const rahRes = await rah.fetchCandidates(
      makeQuery({ publicTags: ["errands"] }),
      {
        clock: fixedClock,
        env: { PLATFORM_ENV: "production", RENTAHUMAN_API_BASE_URL: "https://rentahuman.ai", RENTAHUMAN_API_KEY: "rah_live_secret" },
        userAgent: "TheNetworkTest/1.0",
        timeoutMs: 5_000,
        maxResponseBytes: 256 * 1024,
        allowLiveNetwork: true,
        fetchImpl: async (input, init) => {
          rahUrl = String(input);
          rahHeaders = Object.fromEntries(new Headers(init?.headers).entries());
          return new Response(JSON.stringify({ bounties: [{ id: "b1", title: "Pickup Flyers", location: "NYC", budgetCents: 15_000 }] }), { status: 200 });
        },
      },
    );
    expect(rahRes.ok).toBe(true);
    expect(rahUrl).toContain("https://rentahuman.ai/api/bounties");
    expect(rahHeaders["x-api-key"]).toBe("rah_live_secret");

    // 2. Upwork POST /graphql
    const upwork = new UpworkGigProvider();
    let upwUrl = "";
    let upwMethod = "";
    const upwRes = await upwork.fetchCandidates(
      makeQuery({ publicTags: ["typescript"] }),
      {
        clock: fixedClock,
        env: { PLATFORM_ENV: "production", UPWORK_API_TOKEN: "upw_oauth_tok" },
        userAgent: "TheNetworkTest/1.0",
        timeoutMs: 5_000,
        maxResponseBytes: 256 * 1024,
        allowLiveNetwork: true,
        fetchImpl: async (input, init) => {
          upwUrl = String(input);
          upwMethod = init?.method ?? "GET";
          return new Response(JSON.stringify({
            data: {
              marketplaceJobPostings: {
                edges: [
                  {
                    node: {
                      id: "12345",
                      ciphertext: "~01abcde",
                      title: "TypeScript GraphQL API",
                      description: "Build schema and resolvers.",
                      amount: { rawValue: "1500", currency: "USD" },
                      skills: [{ name: "TypeScript" }],
                    },
                  },
                ],
              },
            },
          }), { status: 200 });
        },
      },
    );
    expect(upwRes.ok).toBe(true);
    expect(upwUrl).toBe("https://api.upwork.com/graphql");
    expect(upwMethod).toBe("POST");
    expect(upwRes.candidates[0]!.url).toBe("https://www.upwork.com/jobs/~01abcde");
    expect(upwRes.candidates[0]!.priceCents).toBe(150_000);

    // 3. YC annual salaryMaxCents (25_000_000 = $250k/yr) must not pass raw as gig priceCents (> 5_000_000)
    const yc = new YcCofounderAndStartupProvider();
    const ycRes = await yc.fetchCandidates(
      makeQuery(),
      makeCtx(async (input) => {
        if (String(input).includes("/cofounders")) return new Response(JSON.stringify({ cofounders: [] }), { status: 200 });
        return new Response(JSON.stringify({
          jobs: [{ id: "waas-250k", title: "Founding Engineer", company: "ScaleUp", description: "NYC role", location: "NYC", salaryMaxCents: 25_000_000 }],
        }), { status: 200 });
      }),
    );
    expect(ycRes.ok).toBe(true);
    expect(ycRes.candidates[0]!.priceCents).toBeLessThanOrEqual(5_000_000);

    // 4. HN Algolia 2-step story_${id} lookup
    const hn = new HnSeekingWorkProvider();
    const hnUrls: string[] = [];
    const hnRes = await hn.fetchCandidates(
      makeQuery({ publicTags: ["rust"] }),
      makeCtx(async (input) => {
        const u = String(input);
        hnUrls.push(u);
        if (u.includes("tags=%28story%2Cask_hn%29")) {
          return new Response(JSON.stringify({
            hits: [{ objectID: "42999001", title: "Ask HN: Who wants to be hired? (December 2026)" }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          hits: [{ objectID: "42999123", created_at_i: Math.floor((NOW - 1000) / 1000), comment_text: "NYC | Rust Systems Engineer | Open to work" }],
        }), { status: 200 });
      }),
    );
    expect(hnRes.ok).toBe(true);
    expect(hnRes.candidates).toHaveLength(1);
    expect(hnUrls).toHaveLength(2);
    expect(hnUrls[1]).toContain("tags=comment%2Cstory_42999001");
    expect(hnUrls[1]).not.toContain("Who+wants+to+be+hired");
  });
});

describe("career city filter matches whole words, not substrings", () => {
  test("RentAHuman drops Mansfield for SF and Queensland for NYC, keeps real city and remote rows", async () => {
    const provider = new RentAHumanBountiesProvider();
    const rowsFor = (rows: Array<{ id: string; location: string }>): typeof fetch =>
      async () =>
        new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: "bounties-1",
          result: {
            bounties: rows.map(row => ({
              id: row.id,
              title: `Task ${row.id}`,
              description: "Help with a local task",
              location: row.location,
              budgetCents: 10_000,
            })),
          },
        }), { status: 200, headers: { "content-type": "application/json" } });

    const sfRes = await provider.fetchCandidates(
      makeQuery({ city: "sf", limit: 10, publicTags: ["photography"] }),
      makeCtx(rowsFor([
        { id: "mansfield", location: "Mansfield, TX" },
        { id: "sf-full", location: "San Francisco, CA" },
        { id: "sf-short", location: "SF, CA" },
        { id: "sf-remote", location: "Remote" },
        { id: "sf-hybrid", location: "Hybrid - Austin, TX" },
      ])),
    );
    expect(sfRes.ok).toBe(true);
    expect(sfRes.candidates.map(c => c.id)).toEqual([
      "rentahuman:sf:sf-full",
      "rentahuman:sf:sf-short",
      "rentahuman:sf:sf-remote",
      "rentahuman:sf:sf-hybrid",
    ]);

    const nycRes = await provider.fetchCandidates(
      makeQuery({ city: "nyc", limit: 10, publicTags: ["photography"] }),
      makeCtx(rowsFor([
        { id: "queensland", location: "Brisbane, Queensland" },
        { id: "nyc-full", location: "New York, NY" },
        { id: "nyc-queens", location: "Queens, NY" },
        { id: "nyc-remote", location: "Remote" },
      ])),
    );
    expect(nycRes.ok).toBe(true);
    expect(nycRes.candidates.map(c => c.id)).toEqual([
      "rentahuman:nyc:nyc-full",
      "rentahuman:nyc:nyc-queens",
      "rentahuman:nyc:nyc-remote",
    ]);
  });
});

describe("structured zero-rate gigs are refused", () => {
  test("RentAHuman and Upwork drop explicit zero budgets and recover malformed budgets from text", async () => {
    const rahRes = await new RentAHumanBountiesProvider().fetchCandidates(
      makeQuery({ limit: 10 }),
      makeCtx(async () => new Response(JSON.stringify({
        result: {
          bounties: [
            { id: "zero", title: "Pickup Flyers", location: "NYC", budgetCents: 0 },
            { id: "paid", title: "Move Boxes", location: "NYC", budgetCents: 15_000 },
            { id: "malformed", title: "Paint Fence", description: "Pay is $500 for the day", location: "NYC", budgetCents: -5 },
            { id: "stringzero", title: "String Zero", description: "Budget is $500", location: "NYC", budgetCents: "0" },
            { id: "stringpaid", title: "String Paid", description: "Budget is $500", location: "NYC", budgetCents: "15000" },
            { id: "oversized", title: "Oversized", description: "Budget is $500", location: "NYC", budgetCents: 6_000_000 },
          ],
        },
      }), { status: 200 })),
    );
    expect(rahRes.candidates.map(c => [c.id, c.priceCents])).toEqual([
      ["rentahuman:nyc:paid", 15_000],
      ["rentahuman:nyc:malformed", 50_000],
      ["rentahuman:nyc:stringpaid", 15_000],
      ["rentahuman:nyc:oversized", undefined],
    ]);

    const upworkRes = await new UpworkGigProvider().fetchCandidates(
      makeQuery({ limit: 10 }),
      makeCtx(async () => new Response(JSON.stringify({
        jobs: [
          { id: "zero", title: "Free Contract", description: "Build it", budgetCents: 0 },
          { id: "paid", title: "Paid Contract", description: "Build it", budgetCents: 90_000 },
          { id: "malformed", title: "Text Contract", description: "Budget is $500", budgetCents: -5 },
          { id: "stringzero", title: "String Zero", description: "Budget is $500", budgetCents: "0" },
          { id: "stringpaid", title: "String Paid", description: "Budget is $500", budgetCents: "15000" },
          { id: "oversized", title: "Oversized", description: "Budget is $500", budgetCents: 6_000_000 },
        ],
      }), { status: 200 })),
    );
    expect(upworkRes.candidates.map(c => [c.id, c.priceCents])).toEqual([
      ["upwork:paid", 90_000],
      ["upwork:malformed", 50_000],
      ["upwork:stringpaid", 15_000],
      ["upwork:oversized", undefined],
    ]);
  });

  test("Upwork GraphQL zero and sub-cent amounts are refused, positive hourly wins, absent or malformed falls back to text", async () => {
    const node = (id: string, extra: Record<string, unknown>) => ({
      node: { id, ciphertext: `~${id}`, title: `Contract ${id}`, description: "Build it", ...extra },
    });
    const res = await new UpworkGigProvider().fetchCandidates(
      makeQuery({ limit: 10 }),
      makeCtx(
        async () => new Response(JSON.stringify({
          data: {
            marketplaceJobPostings: {
              edges: [
                node("zeroempty", { description: "", amount: { rawValue: "0.00", currency: "USD" } }),
                node("zerosupplies", { description: "Supplies cost $40 - $60.", amount: { rawValue: "0.00", currency: "USD" } }),
                node("subcent", { amount: { rawValue: "0.004", currency: "USD" } }),
                node("zerohourly", {
                  amount: { rawValue: "0.00", currency: "USD" },
                  hourlyBudgetMin: { rawValue: "30" },
                  hourlyBudgetMax: { rawValue: "45" },
                }),
                node("hourlyzero", { description: "Budget is $500", hourlyBudgetMax: { rawValue: "0.00" } }),
                node("blank", { description: "Budget is $500", amount: { rawValue: " ", currency: "USD" } }),
                node("malformed", { description: "Budget is $600", amount: { rawValue: "abc", currency: "USD" } }),
                node("absent", { description: "Budget is $700" }),
                node("oversized", { description: "Budget is $500", amount: { rawValue: "60000", currency: "USD" } }),
                node("oversizedhourly", {
                  description: "Budget is $500",
                  amount: { rawValue: "60000", currency: "USD" },
                  hourlyBudgetMax: { rawValue: "45" },
                }),
              ],
            },
          },
        }), { status: 200 }),
        { PLATFORM_ENV: "production", MOCK_SERVICES_URL: undefined, UPWORK_API_TOKEN: "upw_oauth_tok" },
      ),
    );
    expect(res.candidates.map(c => [c.id, c.priceCents])).toEqual([
      ["upwork:zerohourly", 4_500],
      ["upwork:blank", 50_000],
      ["upwork:malformed", 60_000],
      ["upwork:absent", 70_000],
      ["upwork:oversized", undefined],
      ["upwork:oversizedhourly", 4_500],
    ]);
  });

  test("TaskRabbit and Thumbtack zero quotes do not publish a free price", async () => {
    const res = await new TaskRabbitThumbtackGigProvider().fetchCandidates(
      makeQuery({ limit: 10 }),
      makeCtx(async (input) => {
        const url = String(input);
        if (url.includes("/exchange/taskrabbit/v1/taskers")) {
          return new Response(JSON.stringify({
            taskers: [{ id: "tr-zero", title: "Furniture Assembly", slug: "furniture-assembly", hourlyRateCents: 0 }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          pros: [{ id: "tt-zero", businessName: "Licensed Electricians", categorySlug: "electricians", estimateCents: 0 }],
        }), { status: 200 });
      }),
    );
    expect(res.candidates).toHaveLength(2);
    expect(res.candidates.map(c => c.priceCents)).toEqual([undefined, undefined]);
  });
});
