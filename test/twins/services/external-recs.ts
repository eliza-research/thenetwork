import { DAY, HOUR, SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export interface ExternalRecsTwinOptions {
  clock?: Clock;
  traffic?: TrafficRecorder;
  eventbriteApiToken?: string;
  eventbriteOrgId?: string;
  indeedMcpToken?: string;
  adzunaAppId?: string;
  adzunaAppKey?: string;
  taskrabbitApiToken?: string;
  thumbtackApiToken?: string;
}

export interface PartifulTwinEvent {
  slug: string;
  name: string;
  description: string;
  startDate?: string;
}

export interface ExternalRecsTwin {
  readonly server: TwinServer;
  readonly baseUrl: string;
  readonly lumaWebBaseUrl: string;
  readonly eventbriteApiBaseUrl: string;
  readonly eventbriteApiToken: string;
  readonly eventbriteOrgId: string;
  readonly eventbriteWebBaseUrl: string;
  readonly partifulWebBaseUrl: string;
  readonly greenhouseBaseUrl: string;
  readonly leverBaseUrl: string;
  readonly ashbyBaseUrl: string;
  readonly indeedMcpUrl: string;
  readonly indeedMcpToken: string;
  readonly adzunaBaseUrl: string;
  readonly adzunaAppId: string;
  readonly adzunaAppKey: string;
  readonly hnAlgoliaUrl: string;
  readonly taskrabbitBaseUrl: string;
  readonly taskrabbitApiToken: string;
  readonly thumbtackBaseUrl: string;
  readonly thumbtackApiToken: string;
  readonly rentahumanMcpUrl: string;
  readonly upworkBaseUrl: string;
  readonly ycBaseUrl: string;
  readonly githubBaseUrl: string;
  registerPartifulEvent(event: PartifulTwinEvent): void;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  reset(): void;
  stop(): Promise<void>;
}

const CITY_INFO: Readonly<Record<string, { label: string; short: string; ebSlug: string }>> = {
  nyc: { label: "New York City", short: "NYC", ebSlug: "ny--new-york" },
  sf: { label: "San Francisco", short: "SF", ebSlug: "ca--san-francisco" },
  la: { label: "Los Angeles", short: "LA", ebSlug: "ca--los-angeles" },
  chicago: { label: "Chicago", short: "Chicago", ebSlug: "il--chicago" },
  miami: { label: "Miami", short: "Miami", ebSlug: "fl--miami" },
};

const EB_SLUG_TO_CITY: Readonly<Record<string, string>> = {
  "ny--new-york": "nyc",
  "ca--san-francisco": "sf",
  "ca--los-angeles": "la",
  "il--chicago": "chicago",
  "fl--miami": "miami",
};

function htmlJsonLdPage(title: string, events: Array<Record<string, unknown>>): Response {
  const payload = JSON.stringify({ "@context": "https://schema.org", "@graph": events });
  const html = `<!doctype html><html><head><title>${title}</title><script type="application/ld+json">${payload}</script></head><body><h1>${title}</h1></body></html>`;
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export async function createExternalRecsTwin(opts: ExternalRecsTwinOptions = {}): Promise<ExternalRecsTwin> {
  const clock = opts.clock ?? new SimClock();
  const eventbriteApiToken = opts.eventbriteApiToken ?? "twin-eventbrite-api-token";
  const eventbriteOrgId = opts.eventbriteOrgId ?? "twin-eb-org-42";
  const indeedMcpToken = opts.indeedMcpToken ?? "twin-indeed-mcp-token";
  const adzunaAppId = opts.adzunaAppId ?? "twin-adzuna-app-id";
  const adzunaAppKey = opts.adzunaAppKey ?? "twin-adzuna-app-key";
  const taskrabbitApiToken = opts.taskrabbitApiToken ?? "twin-taskrabbit-token";
  const thumbtackApiToken = opts.thumbtackApiToken ?? "twin-thumbtack-token";

  interface RentAHumanTwinBounty {
    id: string;
    bountyId: string;
    title: string;
    summary: string;
    description: string;
    city: string;
    location: string;
    budgetCents: number;
    status: "open" | "claimed" | "proof_submitted" | "approved";
    workerId?: string;
    proofUrl?: string;
    createdAtMs: number;
  }

  interface UpworkTwinJob {
    id: string;
    city: string;
    title: string;
    summary: string;
    description: string;
    category: string;
    budgetType: "fixed" | "hourly";
    budgetCents: number;
    clientName: string;
    skills: string[];
    remote: boolean;
    url: string;
    postedAtMs: number;
    status: "open" | "closed";
  }

  interface YcTwinJob {
    id: string;
    city: string;
    location: string;
    company: string;
    title: string;
    summary: string;
    description: string;
    salaryMinCents: number;
    salaryMaxCents: number;
    skills: string[];
    remote: boolean;
    url: string;
  }

  interface YcTwinCofounder {
    id: string;
    city: string;
    location: string;
    name: string;
    role: string;
    title: string;
    headline: string;
    domain: string;
    bio: string;
    summary: string;
    lookingFor: string;
    skills: string[];
  }

  interface YcTwinIntro {
    id: string;
    targetKind: "job" | "cofounder";
    targetId: string;
    senderName: string;
    status: "requested";
    createdAtMs: number;
  }

  interface GithubTwinUser {
    id: number;
    login: string;
    name: string;
    company: string;
    city: string;
    location: string;
    bio: string;
    hireable: boolean;
    html_url: string;
    followers: number;
    public_repos: number;
    skills: string[];
  }

  interface ExternalRecsState {
    partifulEvents: Map<string, PartifulTwinEvent>;
    rentahumanBounties: Map<string, RentAHumanTwinBounty>;
    upworkJobs: Map<string, UpworkTwinJob>;
    ycJobs: Map<string, YcTwinJob>;
    ycCofounders: Map<string, YcTwinCofounder>;
    ycIntros: Map<string, YcTwinIntro>;
    githubUsers: Map<string, GithubTwinUser>;
    seq: number;
  }

  const normalizeCityKey = (raw: string): string => {
    const s = raw.trim().toLowerCase();
    if (s === "nyc" || s.includes("new york") || s.includes("brooklyn") || s.includes("manhattan")) return "nyc";
    if (s === "sf" || s.includes("san francisco") || s.includes("bay area")) return "sf";
    if (s === "la" || s.includes("los angeles")) return "la";
    if (s === "chicago" || s === "chi") return "chicago";
    if (s === "miami" || s === "mia") return "miami";
    return "";
  };

  const makeDefaultPartiful = (): Map<string, PartifulTwinEvent> => {
    const map = new Map<string, PartifulTwinEvent>();
    const startIso = new Date(clock.now() + 2 * DAY).toISOString();
    map.set("twinBoardGames123", {
      slug: "twinBoardGames123",
      name: "West Village Board Games & Tea Night",
      description: "Member-hosted tabletop board game evening near Washington Square.",
      startDate: startIso,
    });
    map.set("twinSfRunClub456", {
      slug: "twinSfRunClub456",
      name: "Embarcadero 5K Morning Run & Espresso",
      description: "Friendly waterfront jog ending at Ferry Building coffee.",
      startDate: startIso,
    });
    return map;
  };

  const makeDefaultRentAHuman = (): Map<string, RentAHumanTwinBounty> => {
    const map = new Map<string, RentAHumanTwinBounty>();
    const nowMs = clock.now();
    for (const [cityId, info] of Object.entries(CITY_INFO)) {
      const bountyId = `rah_twin_${cityId}_01`;
      map.set(bountyId, {
        id: bountyId,
        bountyId,
        title: `${info.short} Local Coffee Venue Merch & QR Check`,
        summary: `In-person venue check and table tent photo verification in ${info.label} ($95 fixed).`,
        description: `Visit partner cafe in ${info.label}, verify table card placement, and upload proof photo.`,
        city: cityId,
        location: info.label,
        budgetCents: 9_500,
        status: "open",
        createdAtMs: nowMs - DAY,
      });
    }
    return map;
  };

  const makeDefaultUpwork = (): Map<string, UpworkTwinJob> => {
    const map = new Map<string, UpworkTwinJob>();
    const nowMs = clock.now();
    for (const [cityId, info] of Object.entries(CITY_INFO)) {
      const id = `upw_twin_${cityId}_01`;
      map.set(id, {
        id,
        city: cityId,
        title: `TypeScript & Postgres API Integration (${info.short})`,
        summary: `Fixed-price freelance milestone for local ${info.label} studio ($1,200).`,
        description: `Build deterministic TypeScript REST endpoints and Postgres queries for ${info.label} team.`,
        category: "web_development",
        budgetType: "fixed",
        budgetCents: 120_000,
        clientName: `${info.short} Studio Collective`,
        skills: ["typescript", "postgres", "freelance", "api"],
        remote: true,
        url: `https://www.upwork.com/jobs/${id}`,
        postedAtMs: nowMs - DAY,
        status: "open",
      });
    }
    return map;
  };

  const makeDefaultYcJobs = (): Map<string, YcTwinJob> => {
    const map = new Map<string, YcTwinJob>();
    for (const [cityId, info] of Object.entries(CITY_INFO)) {
      const id = `yc_job_twin_${cityId}_01`;
      map.set(id, {
        id,
        city: cityId,
        location: info.label,
        company: `${info.short} Lattice AI (YC W26)`,
        title: "Founding Full-Stack TypeScript Engineer",
        summary: `Build core TypeScript and distributed workflow tools in ${info.label} ($210k - $250k + equity).`,
        description: `Early-stage YC startup in ${info.label} hiring founding engineer for TypeScript/Postgres stack.`,
        salaryMinCents: 21_000_000,
        salaryMaxCents: 25_000_000,
        skills: ["typescript", "postgres", "react", "startup"],
        remote: false,
        url: `https://www.workatastartup.com/jobs/${id}`,
      });
    }
    return map;
  };

  const makeDefaultYcCofounders = (): Map<string, YcTwinCofounder> => {
    const map = new Map<string, YcTwinCofounder>();
    for (const [cityId, info] of Object.entries(CITY_INFO)) {
      const id = `yc_cf_twin_${cityId}_01`;
      map.set(id, {
        id,
        city: cityId,
        location: info.label,
        name: `Jordan ${info.short}`,
        role: "technical",
        title: `Technical Cofounder seeking GTM partner (${info.short})`,
        headline: `Ex-infra staff engineer building local developer tools in ${info.label}`,
        domain: "developer_tools",
        bio: `Shipping TypeScript and Postgres developer tooling in ${info.label}; seeking product/GTM cofounder.`,
        summary: `Shipping TypeScript and Postgres developer tooling in ${info.label}; seeking product/GTM cofounder.`,
        lookingFor: "product",
        skills: ["typescript", "systems", "cofounder"],
      });
    }
    return map;
  };

  const makeDefaultGithubUsers = (): Map<string, GithubTwinUser> => {
    const map = new Map<string, GithubTwinUser>();
    let idx = 1;
    for (const [cityId, info] of Object.entries(CITY_INFO)) {
      const login = `builder-${cityId}-oss`;
      map.set(login, {
        id: 7000 + idx,
        login,
        name: `Alex ${info.short} Builder`,
        company: `${info.short} Open Labs`,
        city: cityId,
        location: `${info.label} (${info.short})`,
        bio: `Open-source TypeScript and Postgres engineer in ${info.label}, open to work and founding roles.`,
        hireable: true,
        html_url: `https://github.com/${login}`,
        followers: 310 + idx * 15,
        public_repos: 28 + idx,
        skills: ["typescript", "postgres", "engineer", "systems"],
      });
      idx += 1;
    }
    map.set("closed-profile-nyc", {
      id: 7999,
      login: "closed-profile-nyc",
      name: "Not Looking NYC",
      company: "Private Co",
      city: "nyc",
      location: "New York City (NYC)",
      bio: "Not currently looking for roles.",
      hireable: false,
      html_url: "https://github.com/closed-profile-nyc",
      followers: 42,
      public_repos: 5,
      skills: ["typescript"],
    });
    return map;
  };

  const store = new NamespaceStore<ExternalRecsState>(() => ({
    partifulEvents: makeDefaultPartiful(),
    rentahumanBounties: makeDefaultRentAHuman(),
    upworkJobs: makeDefaultUpwork(),
    ycJobs: makeDefaultYcJobs(),
    ycCofounders: makeDefaultYcCofounders(),
    ycIntros: new Map(),
    githubUsers: makeDefaultGithubUsers(),
    seq: 0,
  }));

  let server!: TwinServer;
  server = await createTwinServer({
    service: "external-recs",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "external-recs",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        partifulEvents: st.partifulEvents.size,
        partifulSlugs: [...st.partifulEvents.keys()].sort(),
        rentahumanBounties: st.rentahumanBounties.size,
        upworkJobs: st.upworkJobs.size,
        ycJobs: st.ycJobs.size,
        ycCofounders: st.ycCofounders.size,
        ycIntros: st.ycIntros.size,
        githubUsers: st.githubUsers.size,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      const startIso = new Date(clock.now() + 2 * DAY).toISOString();
      const endIso = new Date(clock.now() + 2 * DAY + 2 * HOUR).toISOString();

      const lumaWebMatch = /^\/web\/luma\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && lumaWebMatch) {
        const slug = decodeURIComponent(lumaWebMatch[1]!).toLowerCase();
        const city = CITY_INFO[slug] ?? CITY_INFO.nyc!;
        return htmlJsonLdPage(`Luma ${city.label}`, [
          {
            "@type": "Event",
            name: `${city.short} Founders & Designers Espresso Meetup`,
            url: `https://lu.ma/twin-${slug}-espresso`,
            description: `Morning coffee conversation for creative builders in ${city.label}.`,
            startDate: startIso,
            endDate: endIso,
            location: {
              "@type": "Place",
              name: `${city.short} Central Roasters`,
              address: { addressLocality: city.label },
            },
          },
        ]);
      }

      const ebOrgMatch = /^\/events\/eventbrite\/v3\/organizations\/([^/]+)\/events\/?$/.exec(url.pathname);
      if (req.method === "GET" && ebOrgMatch) {
        const auth = req.headers.get("authorization") ?? "";
        if (auth !== `Bearer ${eventbriteApiToken}`) {
          return jsonResponse({ error: "INVALID_AUTH", error_description: "Invalid OAuth token" }, 401);
        }
        const orgId = decodeURIComponent(ebOrgMatch[1]!);
        if (orgId !== eventbriteOrgId) {
          return jsonResponse({ error: "NOT_FOUND", error_description: "Organization not found" }, 404);
        }
        const events = Object.entries(CITY_INFO).map(([cityId, info], idx) => ({
          id: `eb_twin_org_${cityId}_${idx + 1}`,
          name: { text: `${info.short} Community Book & Coffee Salon` },
          url: `https://www.eventbrite.com/e/${cityId}-community-salon-${1000 + idx}`,
          summary: `Partner-hosted evening book discussion in ${info.label}.`,
          start: { utc: startIso },
          end: { utc: endIso },
          venue: {
            name: `${info.short} Public Reading Room`,
            address: {
              city: info.label,
              localized_address_display: `100 Main St, ${info.label}`,
            },
          },
        }));
        return jsonResponse({ events, pagination: { object_count: events.length, page_number: 1, page_count: 1 } });
      }

      const ebWebMatch = /^\/web\/eventbrite\/d\/([^/]+)\/(events|singles)\/?$/.exec(url.pathname);
      if (req.method === "GET" && ebWebMatch) {
        const ebSlug = decodeURIComponent(ebWebMatch[1]!).toLowerCase();
        const kind = ebWebMatch[2]!;
        const cityId = EB_SLUG_TO_CITY[ebSlug] ?? "nyc";
        const info = CITY_INFO[cityId] ?? CITY_INFO.nyc!;
        const isSingles = kind === "singles";
        return htmlJsonLdPage(`Eventbrite ${info.label} ${kind}`, [
          {
            "@type": "Event",
            name: isSingles
              ? `${info.short} Morning Coffee & Books Singles Social`
              : `${info.short} Neighborhood Pottery & Tea Workshop`,
            url: `https://www.eventbrite.com/e/twin-${cityId}-${kind}-2001`,
            description: isSingles
              ? `Daytime cafe conversation mixer for adults in ${info.label}.`
              : `Hands-on ceramics and loose-leaf tea afternoon in ${info.label}.`,
            startDate: startIso,
            endDate: endIso,
            location: {
              "@type": "Place",
              name: `${info.short} Studio Commons`,
              address: { addressLocality: info.label },
            },
          },
        ]);
      }

      const partifulMatch = /^\/web\/partiful\/e\/([A-Za-z0-9_-]{4,64})\/?$/.exec(url.pathname);
      if (req.method === "GET" && partifulMatch) {
        const slug = partifulMatch[1]!;
        const stored = st.partifulEvents.get(slug);
        if (!stored) {
          return new Response("Not Found", { status: 404 });
        }
        return htmlJsonLdPage(stored.name, [
          {
            "@type": "Event",
            name: stored.name,
            description: stored.description,
            url: `https://partiful.com/e/${stored.slug}`,
            startDate: stored.startDate ?? startIso,
          },
        ]);
      }

      const ghMatch = /^\/ats\/greenhouse\/v1\/boards\/([^/]+)\/jobs$/.exec(url.pathname);
      if (req.method === "GET" && ghMatch) {
        const slug = decodeURIComponent(ghMatch[1]!);
        const includeContent = url.searchParams.get("content") === "true";
        const updatedIso = new Date(clock.now() - DAY).toISOString();
        return jsonResponse({
          jobs: [
            {
              id: `gh-${slug}-101`,
              internal_job_id: 90101,
              title: "Senior Backend Engineer",
              location: { name: "New York, NY / San Francisco, CA / Hybrid" },
              absolute_url: `https://boards.greenhouse.io/${slug}/jobs/gh-${slug}-101`,
              updated_at: updatedIso,
              first_published: updatedIso,
              company_name: slug,
              descriptionPlain: `Build distributed TypeScript and Postgres systems at ${slug}.`,
              ...(includeContent
                ? {
                    content: `&lt;p&gt;Build distributed TypeScript and Postgres systems at ${slug}.&lt;/p&gt;`,
                    departments: [{ id: 1, name: "Engineering", parent_id: null, child_ids: [] }],
                    offices: [{ id: 1, name: "New York", location: "New York, NY", parent_id: null, child_ids: [] }],
                  }
                : {}),
            },
          ],
          meta: { total: 1 },
        });
      }

      const leverMatch = /^\/ats\/lever\/v0\/postings\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && leverMatch) {
        const slug = decodeURIComponent(leverMatch[1]!);
        return jsonResponse([
          {
            id: `lv-${slug}-202`,
            text: "Staff Product Designer",
            categories: {
              location: "San Francisco / New York / Remote",
              allLocations: ["San Francisco, CA", "New York, NY"],
              team: "Design Systems",
              commitment: "Full-time",
            },
            country: "US",
            workplaceType: "hybrid",
            hostedUrl: `https://jobs.lever.co/${slug}/lv-${slug}-202`,
            applyUrl: `https://jobs.lever.co/${slug}/lv-${slug}-202/apply`,
            createdAt: clock.now() - DAY,
            description: `<p>Lead core product design systems and craft at ${slug}.</p>`,
            descriptionPlain: `Lead core product design systems and craft at ${slug}.`,
            lists: [],
          },
        ]);
      }

      const ashbyMatch = /^\/ats\/ashby\/posting-api\/job-board\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && ashbyMatch) {
        const slug = decodeURIComponent(ashbyMatch[1]!);
        const includeComp = url.searchParams.get("includeCompensation") === "true";
        const publishedAt = new Date(clock.now() - DAY).toISOString();
        return jsonResponse({
          apiVersion: "1",
          jobs: [
            {
              id: `ash-${slug}-303`,
              title: "Founding Infrastructure Engineer",
              department: "Engineering",
              team: "Infrastructure",
              employmentType: "FullTime",
              location: "New York, NY (Hybrid)",
              secondaryLocations: [],
              publishedAt,
              isListed: true,
              isRemote: false,
              workplaceType: "Hybrid",
              jobUrl: `https://jobs.ashbyhq.com/${slug}/ash-${slug}-303`,
              applyUrl: `https://jobs.ashbyhq.com/${slug}/ash-${slug}-303/application`,
              descriptionHtml: `<p>Scale core infrastructure and reliability at ${slug}.</p>`,
              descriptionPlain: `Scale core infrastructure and reliability at ${slug}.`,
              ...(includeComp
                ? {
                    compensation: {
                      compensationTierSummary: "$215k - $255k + equity",
                      scrapeableCompensationSalarySummary: "$215K – $255K",
                      summaryComponents: [
                        {
                          compensationType: "Salary",
                          interval: "1 YEAR",
                          currencyCode: "USD",
                          minValue: 215_000,
                          maxValue: 255_000,
                          summary: "$215K – $255K",
                        },
                      ],
                    },
                  }
                : {}),
            },
          ],
        });
      }

      if (req.method === "POST" && url.pathname === "/mcp/jobs") {
        const auth = req.headers.get("authorization") ?? "";
        if (auth !== `Bearer ${indeedMcpToken}`) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        let rpc: { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown> } };
        try {
          rpc = JSON.parse(bodyText) as typeof rpc;
        } catch {
          return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
        }
        const sessionHeaders = {
          "mcp-session-id": req.headers.get("mcp-session-id") ?? "indeed-mcp-twin-session-1",
        };
        if (rpc.method === "initialize") {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpc.id ?? "init-1",
              result: {
                protocolVersion: "2025-03-26",
                serverInfo: { name: "indeed-mcp-twin", version: "1.0.0" },
                capabilities: { tools: {} },
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202, headers: sessionHeaders });
        }
        if (rpc.method === "tools/list") {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpc.id ?? "list-1",
              result: {
                tools: [
                  {
                    name: "search_jobs",
                    description: "Search jobs on Indeed",
                    inputSchema: {
                      type: "object",
                      properties: {
                        query: { type: "string" },
                        location: { type: "string" },
                        job_type: { type: "string" },
                        page: { type: "number" },
                      },
                      required: ["query"],
                    },
                  },
                  {
                    name: "get_job_details",
                    description: "Get full job details by job_key",
                    inputSchema: {
                      type: "object",
                      properties: { job_key: { type: "string" } },
                      required: ["job_key"],
                    },
                  },
                  { name: "draft_application", description: "Draft a job application" },
                ],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "draft_application") {
          const args = rpc.params?.arguments ?? {};
          const jobId =
            (typeof args.job_key === "string" && args.job_key) ||
            (typeof args.jobId === "string" && args.jobId) ||
            "indeed_twin_job_01";
          const draftPayload = {
            ok: true,
            applicationId: `indeed_app_${jobId}`,
            jobId,
            job_key: jobId,
            status: "drafted",
          };
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpc.id ?? "apply-1",
              result: {
                structuredContent: draftPayload,
                content: [{ type: "text", text: JSON.stringify(draftPayload) }],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "get_job_details") {
          const args = rpc.params?.arguments ?? {};
          const jobKey =
            (typeof args.job_key === "string" && args.job_key) ||
            (typeof args.jobId === "string" && args.jobId) ||
            "indeed_twin_job_01";
          const detailPayload = {
            job_key: jobKey,
            id: jobKey,
            title: "Senior Engineering Lead",
            company: "Harbor Systems",
            location: "New York City",
            salary: "$195k - $235k",
            job_type: "fulltime",
            snippet: "Full-time engineering role based in New York City.",
            description: "Full-time engineering role based in New York City.",
            posted_date: new Date(clock.now() - DAY).toISOString().slice(0, 10),
            url: `https://www.indeed.com/viewjob?jk=${encodeURIComponent(jobKey)}`,
          };
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpc.id ?? "detail-1",
              result: {
                structuredContent: detailPayload,
                content: [{ type: "text", text: JSON.stringify(detailPayload) }],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (rpc.method !== "tools/call" || rpc.params?.name !== "search_jobs") {
          return jsonResponse(
            { jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Unknown tool" } },
            200,
            sessionHeaders,
          );
        }
        const args = rpc.params?.arguments ?? {};
        const location =
          (typeof args.location === "string" && args.location.trim()) ||
          (typeof args.city === "string" && args.city.trim()) ||
          "New York City";
        const queryTerm =
          (typeof args.query === "string" && args.query.trim()) ||
          (typeof args.search_term === "string" && args.search_term.trim()) ||
          (typeof args.keywords === "string" && args.keywords.trim()) ||
          "engineering";
        const pageNum = typeof args.page === "number" && Number.isFinite(args.page) ? Math.max(1, Math.floor(args.page)) : 1;
        const postedDate = new Date(clock.now() - DAY).toISOString().slice(0, 10);
        const results = [
          {
            job_key: "indeed_twin_job_01",
            id: "indeed_twin_job_01",
            title: `Senior ${queryTerm} Lead`,
            company: "Harbor Systems",
            location,
            salary: "$195k - $235k",
            compensation: "$195k - $235k",
            job_type: "fulltime",
            snippet: `Full-time ${queryTerm} role based in ${location}.`,
            summary: `Full-time ${queryTerm} role based in ${location}.`,
            posted_date: postedDate,
            url: "https://www.indeed.com/viewjob?jk=indeed_twin_job_01",
          },
        ];
        const structured = { results, jobs: results, total_count: results.length, page: pageNum };
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpc.id ?? "search-1",
            result: {
              structuredContent: structured,
              content: [{ type: "text", text: JSON.stringify(structured) }],
            },
          },
          200,
          sessionHeaders,
        );
      }

      const adzunaMatch = /^\/jobs\/adzuna\/v1\/api\/jobs\/([a-z]{2})\/search\/(\d+)$/.exec(url.pathname);
      if (req.method === "GET" && adzunaMatch) {
        const appId = url.searchParams.get("app_id");
        const appKey = url.searchParams.get("app_key");
        if (appId !== adzunaAppId || appKey !== adzunaAppKey) {
          return jsonResponse({ error: "Invalid Adzuna credentials" }, 401);
        }
        const country = adzunaMatch[1]!;
        const page = adzunaMatch[2]!;
        const where = url.searchParams.get("where") ?? (country === "gb" ? "London" : "New York City");
        const jobId = page === "1" ? "adz_twin_501" : `adz_twin_501_${country}_p${page}`;
        const createdIso = new Date(clock.now() - DAY).toISOString();
        return jsonResponse({
          __CLASS__: "Adzuna::API::Response::JobSearchResults",
          count: 1,
          mean: 165_000,
          results: [
            {
              id: jobId,
              title: "Operations Strategy Manager",
              company: { display_name: "Northstar Logistics" },
              description: `Lead regional operations planning in ${where}.`,
              created: createdIso,
              redirect_url: `https://www.adzuna.com/land/ad/${encodeURIComponent(jobId)}?utm_medium=api`,
              salary_min: 145_000,
              salary_max: 185_000,
              salary_is_predicted: "0",
              contract_type: "permanent",
              contract_time: "full_time",
              location: {
                display_name: where,
                area: [country === "gb" ? "UK" : "US", where],
              },
              category: { tag: "admin-jobs", label: "Admin Jobs" },
              latitude: country === "gb" ? 51.5074 : 40.7128,
              longitude: country === "gb" ? -0.1278 : -74.006,
            },
          ],
        });
      }

      if (
        req.method === "GET" &&
        (url.pathname === "/discovery/hn" ||
          url.pathname === "/discovery/hn/api/v1/search" ||
          url.pathname === "/discovery/hn/api/v1/search_by_date" ||
          url.pathname === "/jobs/hn/api/v1/search" ||
          url.pathname === "/jobs/hn/api/v1/search_by_date")
      ) {
        const q = url.searchParams.get("query") ?? "";
        const qLower = q.toLowerCase();
        const tagsParam = (url.searchParams.get("tags") ?? "").trim().toLowerCase();
        const numericFiltersParam = (url.searchParams.get("numericFilters") ?? "").trim();
        const hitsPerPageRaw = Number(url.searchParams.get("hitsPerPage") ?? "20");
        const hitsPerPage = Number.isFinite(hitsPerPageRaw) && hitsPerPageRaw > 0 ? Math.min(100, Math.floor(hitsPerPageRaw)) : 20;
        const pageRaw = Number(url.searchParams.get("page") ?? "0");
        const page = Number.isFinite(pageRaw) && pageRaw >= 0 ? Math.floor(pageRaw) : 0;

        const createdAtI = Math.floor(clock.now() / 1000) - 86_400;
        const createdAtIso = new Date(createdAtI * 1000).toISOString();
        const labelQ = q || "NYC";

        const storyHits = [
          {
            objectID: "43001000",
            story_id: 43001000,
            title: "Ask HN: Who is hiring? (November 2026)",
            author: "whoishiring",
            url: null,
            points: 312,
            num_comments: 420,
            children: [43001988],
            created_at_i: createdAtI,
            created_at: createdAtIso,
            updated_at: createdAtIso,
            _tags: ["story", "ask_hn", "author_whoishiring", "story_43001000"],
            _highlightResult: {
              title: { value: "Ask HN: Who is hiring? (November 2026)", matchLevel: "full", matchedWords: ["hiring"] },
              author: { value: "whoishiring", matchLevel: "none", matchedWords: [] },
            },
          },
          {
            objectID: "43001001",
            story_id: 43001001,
            title: "Ask HN: Who wants to be hired? (November 2026)",
            author: "whoishiring",
            url: null,
            points: 184,
            num_comments: 210,
            children: [43001989],
            created_at_i: createdAtI,
            created_at: createdAtIso,
            updated_at: createdAtIso,
            _tags: ["story", "ask_hn", "author_whoishiring", "story_43001001"],
            _highlightResult: {
              title: { value: "Ask HN: Who wants to be hired? (November 2026)", matchLevel: "full", matchedWords: ["hired"] },
              author: { value: "whoishiring", matchLevel: "none", matchedWords: [] },
            },
          },
        ];

        const commentHits = [
          {
            objectID: "43001988",
            story_id: 43001000,
            story_title: "Ask HN: Who is hiring?",
            title: null,
            author: "hn_hiring_1",
            url: null,
            story_url: "https://news.ycombinator.com/item?id=43001000",
            points: 48,
            num_comments: null,
            children: [],
            created_at_i: createdAtI,
            created_at: createdAtIso,
            updated_at: createdAtIso,
            comment_text: `Meridian Labs | Staff Systems Engineer | ${labelQ} | Building verifiable software tools in TypeScript and Postgres.`,
            _tags: ["comment", "author_hn_hiring_1", "story_43001000"],
            _highlightResult: {
              comment_text: {
                value: `Meridian Labs | Staff Systems Engineer | ${labelQ} | Building verifiable software tools in TypeScript and Postgres.`,
                matchLevel: "full",
                matchedWords: [],
              },
              author: { value: "hn_hiring_1", matchLevel: "none", matchedWords: [] },
            },
          },
          {
            objectID: "43001989",
            story_id: 43001001,
            story_title: "Ask HN: Who wants to be hired?",
            title: null,
            author: "hn_seeker_1",
            url: null,
            story_url: "https://news.ycombinator.com/item?id=43001001",
            points: 24,
            num_comments: null,
            children: [],
            created_at_i: createdAtI,
            created_at: createdAtIso,
            updated_at: createdAtIso,
            comment_text: `Location: ${labelQ} | Remote: Hybrid | Technologies: React, TypeScript, Postgres | Seeking founding engineer or cofounder role.`,
            _tags: ["comment", "author_hn_seeker_1", "story_43001001"],
            _highlightResult: {
              comment_text: {
                value: `Location: ${labelQ} | Remote: Hybrid | Technologies: React, TypeScript, Postgres | Seeking founding engineer or cofounder role.`,
                matchLevel: "full",
                matchedWords: [],
              },
              author: { value: "hn_seeker_1", matchLevel: "none", matchedWords: [] },
            },
          },
        ];

        const wantsStory = tagsParam.includes("story") && !tagsParam.includes("comment") && !/story_\d+/.test(tagsParam);
        const storyIdTagMatch = /story_(\d+)/.exec(tagsParam);
        const seeking =
          storyIdTagMatch?.[1] === "43001001" ||
          qLower.includes("wants to be hired") ||
          qLower.includes("seeking");
        const hiring =
          storyIdTagMatch?.[1] === "43001000" ||
          (qLower.includes("who is hiring") && !qLower.includes("wants to be hired"));

        let pool: Array<Record<string, unknown>>;
        if (wantsStory) {
          pool = seeking ? [storyHits[1]!] : hiring ? [storyHits[0]!] : storyHits;
        } else if (storyIdTagMatch) {
          const targetStoryId = Number(storyIdTagMatch[1]);
          pool = commentHits.filter((h) => h.story_id === targetStoryId);
        } else {
          pool = seeking ? [commentHits[1]!] : [commentHits[0]!];
        }

        if (numericFiltersParam) {
          for (const clause of numericFiltersParam.split(",").map((c) => c.trim()).filter(Boolean)) {
            const m = /^created_at_i(>=|<=|>|<|=)(\d+)$/.exec(clause);
            if (!m) continue;
            const op = m[1]!;
            const rhs = Number(m[2]!);
            pool = pool.filter((h) => {
              const lhs = typeof h.created_at_i === "number" ? h.created_at_i : 0;
              if (op === ">") return lhs > rhs;
              if (op === ">=") return lhs >= rhs;
              if (op === "<") return lhs < rhs;
              if (op === "<=") return lhs <= rhs;
              return lhs === rhs;
            });
          }
        }

        const start = page * hitsPerPage;
        const pageHits = pool.slice(start, start + hitsPerPage);
        return jsonResponse({
          exhaustive: { nbHits: true, typo: true },
          exhaustiveNbHits: true,
          exhaustiveTypo: true,
          hits: pageHits,
          hitsPerPage,
          nbHits: pool.length,
          nbPages: pool.length === 0 ? 0 : Math.ceil(pool.length / hitsPerPage),
          page,
          params: url.search.replace(/^\?/, ""),
          processingTimeMS: 1,
          processingTimingsMS: { _request: { roundTrip: 1 }, total: 1 },
          query: q,
          serverTimeMS: 1,
        });
      }

      if (req.method === "POST" && url.pathname === "/exchange/taskrabbit/v1/tasks") {
        const auth = req.headers.get("authorization") ?? "";
        if (auth !== `Bearer ${taskrabbitApiToken}`) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        return jsonResponse(
          {
            ok: true,
            status: "requested",
            task: {
              id: "tr_task_twin_1",
              listingId: typeof body.taskerId === "string" ? body.taskerId : "tr_nyc_101",
              site: "taskrabbit",
              status: "requested",
              createdAtMs: clock.now(),
            },
          },
          201,
        );
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/exchange/thumbtack/v2/quotes" || url.pathname === "/exchange/thumbtack/v1/quotes")
      ) {
        const auth = req.headers.get("authorization") ?? "";
        if (auth !== `Bearer ${thumbtackApiToken}`) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        return jsonResponse(
          {
            ok: true,
            status: "sent",
            quote: {
              id: "tt_quote_twin_1",
              listingId: typeof body.proId === "string" ? body.proId : "tt_nyc_202",
              site: "thumbtack",
              status: "sent",
              createdAtMs: clock.now(),
            },
          },
          201,
        );
      }

      if (req.method === "GET" && url.pathname === "/exchange/taskrabbit/v1/taskers") {
        const auth = req.headers.get("authorization") ?? "";
        if (auth !== `Bearer ${taskrabbitApiToken}`) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const city = url.searchParams.get("city") ?? "nyc";
        const skill = url.searchParams.get("skill") ?? "handyman";
        return jsonResponse({
          taskers: [
            {
              id: `tr_${city}_101`,
              title: `Furniture Assembly & ${skill} Pro`,
              summary: `Background-checked local Tasker serving ${city.toUpperCase()}.`,
              slug: "furniture-assembly",
              hourlyRateCents: 6500,
            },
          ],
        });
      }

      if (
        req.method === "GET" &&
        (url.pathname === "/exchange/thumbtack/v2/pros" || url.pathname === "/exchange/thumbtack/v1/pros")
      ) {
        const auth = req.headers.get("authorization") ?? "";
        if (auth !== `Bearer ${thumbtackApiToken}`) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const city = url.searchParams.get("city") ?? "nyc";
        const category = url.searchParams.get("category") ?? "handyman";
        return jsonResponse({
          pros: [
            {
              id: `tt_${city}_202`,
              title: `Certified ${category} Specialist`,
              summary: `Top-rated vetted local pro serving ${city.toUpperCase()}.`,
              categorySlug: "handyman",
              estimateCents: 12000,
            },
          ],
        });
      }

      if (req.method === "POST" && url.pathname === "/ops/rentahuman/api/mcp") {
        let rpc: { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown> } };
        try {
          rpc = JSON.parse(bodyText) as typeof rpc;
        } catch {
          return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
        }
        const rpcId = rpc.id ?? "rah-1";
        const sessionHeaders = {
          "mcp-session-id": req.headers.get("mcp-session-id") ?? "rah-mcp-twin-session-1",
        };
        if (rpc.method === "initialize") {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                protocolVersion: "2025-03-26",
                serverInfo: { name: "rentahuman-mcp-twin", version: "1.0.0" },
                capabilities: { tools: {} },
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202, headers: sessionHeaders });
        }
        if (rpc.method === "tools/list") {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                tools: [
                  { name: "list_bounties", description: "List open local bounties" },
                  { name: "get_bounty", description: "Fetch a single bounty by id" },
                  { name: "create_bounty", description: "Create a local bounty" },
                  { name: "claim_bounty", description: "Claim a bounty" },
                  { name: "submit_proof", description: "Submit bounty proof" },
                  { name: "approve_proof", description: "Approve bounty proof" },
                ],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (rpc.method !== "tools/call") {
          return jsonResponse(
            { jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: "Unknown method" } },
            200,
            sessionHeaders,
          );
        }
        const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
        const args = rpc.params?.arguments ?? {};
        if (toolName === "list_bounties") {
          const cityFilter = normalizeCityKey(typeof args.city === "string" ? args.city : "");
          const keywords = typeof args.keywords === "string" ? args.keywords.trim().toLowerCase() : "";
          const limit = Math.max(1, Math.min(25, typeof args.limit === "number" ? args.limit : 15));
          const all = [...st.rentahumanBounties.values()].filter((b) => !cityFilter || b.city === cityFilter);
          const matched = keywords
            ? all.filter((b) => `${b.title} ${b.summary} ${b.description} ${b.location}`.toLowerCase().includes(keywords))
            : all;
          const bounties = (matched.length > 0 ? matched : all).slice(0, limit);
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                bounties,
                structuredContent: { bounties, total: bounties.length },
                content: [{ type: "text", text: JSON.stringify({ bounties, total: bounties.length }) }],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (toolName === "get_bounty") {
          const targetId =
            (typeof args.bounty_id === "string" && args.bounty_id) ||
            (typeof args.bountyId === "string" && args.bountyId) ||
            "";
          const bounty = st.rentahumanBounties.get(targetId);
          if (!bounty) {
            return jsonResponse(
              { jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${targetId} not found` } },
              200,
              sessionHeaders,
            );
          }
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                bounty,
                structuredContent: { bounty },
                content: [{ type: "text", text: JSON.stringify({ bounty }) }],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (toolName === "create_bounty") {
          const payObj = args.pay && typeof args.pay === "object" && !Array.isArray(args.pay) ? (args.pay as Record<string, unknown>) : undefined;
          const locObj =
            args.location && typeof args.location === "object" && !Array.isArray(args.location)
              ? (args.location as Record<string, unknown>)
              : undefined;
          const payoutCents =
            typeof payObj?.amount === "number" && Number.isFinite(payObj.amount)
              ? Math.round(payObj.amount)
              : typeof args.budgetCents === "number" && Number.isFinite(args.budgetCents)
                ? Math.round(args.budgetCents)
                : typeof args.budget_cents === "number" && Number.isFinite(args.budget_cents)
                  ? Math.round(args.budget_cents)
                  : typeof args.payout_usd === "number" && Number.isFinite(args.payout_usd)
                    ? Math.round(args.payout_usd * 100)
                    : 7_500;
          const buyerFeeCents = Math.round(payoutCents * 0.18);
          const totalCents = payoutCents + buyerFeeCents;

          if (args.dryRun === true) {
            const dryRunPayload = {
              dryRun: {
                preview: { status: "draft", funding: { status: "unfunded" } },
                cost: {
                  payout: { amount: payoutCents, currency: "usd" },
                  fee: { amount: buyerFeeCents, currency: "usd" },
                  total: { amount: totalCents, currency: "usd" },
                },
              },
            };
            return jsonResponse(
              {
                jsonrpc: "2.0",
                id: rpcId,
                result: {
                  structuredContent: dryRunPayload,
                  content: [{ type: "text", text: JSON.stringify(dryRunPayload) }],
                },
              },
              200,
              sessionHeaders,
            );
          }
          st.seq += 1;
          const rawCity =
            (typeof locObj?.city === "string" && locObj.city) ||
            (typeof args.city === "string" && args.city) ||
            "nyc";
          const cityKey = normalizeCityKey(rawCity) || "nyc";
          const cityInfo = CITY_INFO[cityKey] ?? CITY_INFO.nyc!;
          const bountyId = `rah_twin_${cityKey}_${st.seq + 10}`;
          const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "Local Field Bounty";
          const desc =
            typeof args.description === "string" && args.description.trim()
              ? args.description.trim()
              : `Paid local task in ${cityInfo.label}.`;
          const created: RentAHumanTwinBounty = {
            id: bountyId,
            bountyId,
            title,
            summary: desc,
            description: desc,
            city: cityKey,
            location: cityInfo.label,
            budgetCents: payoutCents,
            status: "open",
            createdAtMs: clock.now(),
          };
          st.rentahumanBounties.set(bountyId, created);
          const structured = {
            bountyId,
            bounty_id: bountyId,
            status: "open",
            isChargeUnread: false,
            charge: { amount: totalCents, currency: "usd" },
            payout: { amount: payoutCents, currency: "usd" },
            fee: { amount: buyerFeeCents, currency: "usd" },
            bounty: created,
          };
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                bounty_id: bountyId,
                bountyId,
                status: "open",
                bounty: created,
                structuredContent: structured,
                content: [{ type: "text", text: JSON.stringify(structured) }],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (toolName === "claim_bounty" || toolName === "submit_proof" || toolName === "approve_proof") {
          const targetId =
            (typeof args.bounty_id === "string" && args.bounty_id) ||
            (typeof args.bountyId === "string" && args.bountyId) ||
            "";
          const bounty = st.rentahumanBounties.get(targetId);
          if (!bounty) {
            return jsonResponse(
              { jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${targetId} not found` } },
              200,
              sessionHeaders,
            );
          }
          if (toolName === "claim_bounty") {
            bounty.status = "claimed";
            bounty.workerId = typeof args.worker_id === "string" ? args.worker_id : "wrk_twin_1";
          } else if (toolName === "submit_proof") {
            bounty.status = "proof_submitted";
            bounty.proofUrl =
              typeof args.proof_url === "string" ? args.proof_url : `https://rentahuman.ai/proofs/${bounty.bountyId}.jpg`;
          } else {
            bounty.status = "approved";
          }
          const actionPayload = {
            bounty_id: bounty.bountyId,
            bountyId: bounty.bountyId,
            tool: toolName,
            status: bounty.status,
            worker_id: bounty.workerId,
            proof_url: bounty.proofUrl,
          };
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                ...actionPayload,
                structuredContent: actionPayload,
                content: [{ type: "text", text: JSON.stringify(actionPayload) }],
              },
            },
            200,
            sessionHeaders,
          );
        }
        return jsonResponse(
          { jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: "Unknown tool" } },
          200,
          sessionHeaders,
        );
      }

      if (
        req.method === "GET" &&
        (url.pathname === "/ops/rentahuman/bounties" || url.pathname === "/ops/rentahuman/api/bounties")
      ) {
        const cityFilter = normalizeCityKey(url.searchParams.get("city") ?? "");
        const bounties = [...st.rentahumanBounties.values()].filter((b) => !cityFilter || b.city === cityFilter);
        return jsonResponse({ bounties, total: bounties.length });
      }

      if (
        (url.pathname === "/exchange/upwork/jobs" || url.pathname === "/exchange/upwork/v1/jobs") &&
        req.method === "GET"
      ) {
        const cityFilter = normalizeCityKey(url.searchParams.get("city") ?? "");
        const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("skills") ?? "").trim().toLowerCase();
        const limit = Math.max(1, Math.min(25, Number(url.searchParams.get("limit") ?? "15") || 15));
        const byCity = [...st.upworkJobs.values()]
          .filter((j) => j.status === "open")
          .filter((j) => !cityFilter || j.city === cityFilter || j.remote);
        const tokens = q.split(/[\s,]+/).filter((t) => t.length >= 2);
        const matched = tokens.length > 0
          ? byCity.filter((j) => {
              const hay = `${j.title} ${j.description} ${j.category} ${j.skills.join(" ")}`.toLowerCase();
              return tokens.some((t) => hay.includes(t));
            })
          : byCity;
        const prioritized = (matched.length > 0 ? matched : byCity).sort((a, b) =>
          (a.city === cityFilter ? 0 : 1) - (b.city === cityFilter ? 0 : 1),
        );
        const jobs = prioritized.slice(0, limit);
        return jsonResponse({ platform: "upwork", jobs, total: jobs.length });
      }

      if (
        (url.pathname === "/exchange/upwork/jobs" || url.pathname === "/exchange/upwork/v1/jobs") &&
        req.method === "POST"
      ) {
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        st.seq += 1;
        const cityKey = normalizeCityKey(typeof body.city === "string" ? body.city : "nyc") || "nyc";
        const id = `upw_twin_${cityKey}_${st.seq + 10}`;
        const desc = typeof body.description === "string" && body.description.trim()
          ? body.description.trim()
          : "Remote or local freelance milestone gig.";
        const job: UpworkTwinJob = {
          id,
          city: cityKey,
          title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Freelance Project",
          summary: desc,
          description: desc,
          category: typeof body.category === "string" ? body.category : "web_development",
          budgetType: body.budgetType === "hourly" ? "hourly" : "fixed",
          budgetCents: typeof body.budgetCents === "number" && Number.isFinite(body.budgetCents) ? Math.max(5_000, Math.round(body.budgetCents)) : 60_000,
          clientName: typeof body.clientName === "string" && body.clientName.trim() ? body.clientName.trim() : "Local Client",
          skills: Array.isArray(body.skills) ? body.skills.map(String) : ["typescript"],
          remote: body.remote !== false,
          url: `https://www.upwork.com/jobs/${id}`,
          postedAtMs: clock.now(),
          status: "open",
        };
        st.upworkJobs.set(id, job);
        return jsonResponse({ ok: true, job }, 201);
      }

      if ((url.pathname === "/jobs/yc/jobs" || url.pathname === "/jobs/yc/v1/jobs") && req.method === "GET") {
        const cityFilter = normalizeCityKey(url.searchParams.get("city") ?? "");
        const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim().toLowerCase();
        const limit = Math.max(1, Math.min(25, Number(url.searchParams.get("limit") ?? "15") || 15));
        const byCity = [...st.ycJobs.values()].filter((j) => !cityFilter || j.city === cityFilter || j.remote);
        const tokens = q.split(/[\s,]+/).filter((t) => t.length >= 2);
        const matched = tokens.length > 0
          ? byCity.filter((j) => {
              const hay = `${j.company} ${j.title} ${j.description} ${j.skills.join(" ")}`.toLowerCase();
              return tokens.some((t) => hay.includes(t));
            })
          : byCity;
        const jobs = (matched.length > 0 ? matched : byCity).slice(0, limit);
        return jsonResponse({ platform: "ycombinator", jobs, total: jobs.length });
      }

      if ((url.pathname === "/jobs/yc/cofounders" || url.pathname === "/jobs/yc/v1/cofounders") && req.method === "GET") {
        const cityFilter = normalizeCityKey(url.searchParams.get("city") ?? "");
        const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim().toLowerCase();
        const limit = Math.max(1, Math.min(25, Number(url.searchParams.get("limit") ?? "15") || 15));
        const byCity = [...st.ycCofounders.values()].filter((c) => !cityFilter || c.city === cityFilter);
        const tokens = q.split(/[\s,]+/).filter((t) => t.length >= 2);
        const matched = tokens.length > 0
          ? byCity.filter((c) => {
              const hay = `${c.name} ${c.title} ${c.domain} ${c.bio} ${c.skills.join(" ")}`.toLowerCase();
              return tokens.some((t) => hay.includes(t));
            })
          : byCity;
        const cofounders = (matched.length > 0 ? matched : byCity).slice(0, limit);
        return jsonResponse({ platform: "ycombinator", cofounders, total: cofounders.length });
      }

      if ((url.pathname === "/jobs/yc/intros" || url.pathname === "/jobs/yc/v1/intros") && req.method === "POST") {
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        const targetKind = body.targetKind === "job" ? "job" : "cofounder";
        const targetId = typeof body.targetId === "string" ? body.targetId : "";
        const exists = targetKind === "job" ? st.ycJobs.has(targetId) : st.ycCofounders.has(targetId);
        if (!exists) {
          return jsonResponse({ ok: false, error: "target_not_found", targetKind, targetId }, 404);
        }
        st.seq += 1;
        const intro: YcTwinIntro = {
          id: `yc_intro_twin_${st.seq}`,
          targetKind,
          targetId,
          senderName: typeof body.senderName === "string" && body.senderName.trim() ? body.senderName.trim() : "Network Founder",
          status: "requested",
          createdAtMs: clock.now(),
        };
        st.ycIntros.set(intro.id, intro);
        return jsonResponse({ ok: true, intro }, 201);
      }

      if ((url.pathname === "/jobs/yc/intros" || url.pathname === "/jobs/yc/v1/intros") && req.method === "GET") {
        const intros = [...st.ycIntros.values()];
        return jsonResponse({ platform: "ycombinator", intros, total: intros.length });
      }

      if (
        req.method === "GET" &&
        (url.pathname === "/discovery/github/search/users" || url.pathname === "/discovery/github")
      ) {
        const qRaw = (url.searchParams.get("q") ?? "").trim();
        const qLower = qRaw.toLowerCase();
        const perPage = Math.max(1, Math.min(25, Number(url.searchParams.get("per_page") ?? "15") || 15));
        const requireHireable = qLower.includes("is:hireable");
        const locMatch = /location:"([^"]+)"|location:(\S+)/i.exec(qRaw);
        const cityFilter = normalizeCityKey(locMatch?.[1] ?? locMatch?.[2] ?? "");
        const stripped = qLower
          .replace(/location:"[^"]*"|location:\S+|language:\S+|is:\S+|type:\S+|in:\S+/g, " ")
          .replace(/"/g, " ")
          .split(/[\s,+]+/)
          .filter((t) => t.length >= 2);
        const pool = [...st.githubUsers.values()]
          .filter((u) => !requireHireable || u.hireable)
          .filter((u) => !cityFilter || u.city === cityFilter);
        const matched = stripped.length > 0
          ? pool.filter((u) => {
              const hay = `${u.login} ${u.name} ${u.company} ${u.location} ${u.bio} ${u.skills.join(" ")}`.toLowerCase();
              return stripped.some((t) => hay.includes(t));
            })
          : pool;
        const selected = (matched.length > 0 ? matched : pool).slice(0, perPage);
        // Real GitHub GET /search/users returns summary user objects only (no name/bio/location/company/hireable).
        // Callers must hydrate full profile fields via GET /users/:login.
        const items = selected.map((u) => ({
          login: u.login,
          id: u.id,
          node_id: `MDQ6VXNlcj${u.id}`,
          avatar_url: `https://avatars.githubusercontent.com/u/${u.id}?v=4`,
          gravatar_id: "",
          url: `${server.origin}/discovery/github/users/${encodeURIComponent(u.login)}`,
          html_url: u.html_url,
          followers_url: `https://api.github.com/users/${u.login}/followers`,
          following_url: `https://api.github.com/users/${u.login}/following{/other_user}`,
          gists_url: `https://api.github.com/users/${u.login}/gists{/gist_id}`,
          starred_url: `https://api.github.com/users/${u.login}/starred{/owner}{/repo}`,
          subscriptions_url: `https://api.github.com/users/${u.login}/subscriptions`,
          organizations_url: `https://api.github.com/users/${u.login}/orgs`,
          repos_url: `https://api.github.com/users/${u.login}/repos`,
          events_url: `https://api.github.com/users/${u.login}/events{/privacy}`,
          received_events_url: `https://api.github.com/users/${u.login}/received_events`,
          type: "User",
          user_view_type: "public",
          site_admin: false,
          score: 1,
        }));
        return jsonResponse({ total_count: items.length, incomplete_results: false, items });
      }

      const ghUserMatch = /^\/discovery\/github\/users\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && ghUserMatch) {
        const login = decodeURIComponent(ghUserMatch[1]!);
        const found = st.githubUsers.get(login);
        if (!found) {
          return jsonResponse({ message: "Not Found" }, 404);
        }
        return jsonResponse({
          ...found,
          node_id: `MDQ6VXNlcj${found.id}`,
          avatar_url: `https://avatars.githubusercontent.com/u/${found.id}?v=4`,
          gravatar_id: "",
          url: `${server.origin}/discovery/github/users/${encodeURIComponent(found.login)}`,
          type: "User",
          user_view_type: "public",
          site_admin: false,
        });
      }

      return jsonResponse({ error: `Unknown external-recs twin route: ${req.method} ${url.pathname}` }, 404);
    },
  });

  return {
    server,
    baseUrl: server.origin,
    lumaWebBaseUrl: `${server.origin}/web/luma`,
    eventbriteApiBaseUrl: `${server.origin}/events/eventbrite`,
    eventbriteApiToken,
    eventbriteOrgId,
    eventbriteWebBaseUrl: `${server.origin}/web/eventbrite`,
    partifulWebBaseUrl: `${server.origin}/web/partiful`,
    greenhouseBaseUrl: `${server.origin}/ats/greenhouse`,
    leverBaseUrl: `${server.origin}/ats/lever`,
    ashbyBaseUrl: `${server.origin}/ats/ashby`,
    indeedMcpUrl: `${server.origin}/mcp/jobs`,
    indeedMcpToken,
    adzunaBaseUrl: `${server.origin}/jobs/adzuna`,
    adzunaAppId,
    adzunaAppKey,
    hnAlgoliaUrl: `${server.origin}/discovery/hn`,
    taskrabbitBaseUrl: `${server.origin}/exchange/taskrabbit/v1`,
    taskrabbitApiToken,
    thumbtackBaseUrl: `${server.origin}/exchange/thumbtack/v2`,
    thumbtackApiToken,
    rentahumanMcpUrl: `${server.origin}/ops/rentahuman/api/mcp`,
    upworkBaseUrl: `${server.origin}/exchange/upwork`,
    ycBaseUrl: `${server.origin}/jobs/yc`,
    githubBaseUrl: `${server.origin}/discovery/github`,
    registerPartifulEvent(event) {
      store.defaultState.partifulEvents.set(event.slug, structuredClone(event));
    },
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
