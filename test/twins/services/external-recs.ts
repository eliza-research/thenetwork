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
        bio: `Open-source TypeScript and Postgres engineer in ${info.label}, open to founding roles.`,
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
        return jsonResponse({
          jobs: [
            {
              id: `gh-${slug}-101`,
              title: "Senior Backend Engineer",
              location: { name: "New York, NY / San Francisco, CA / Hybrid" },
              descriptionPlain: `Build distributed TypeScript and Postgres systems at ${slug}.`,
            },
          ],
        });
      }

      const leverMatch = /^\/ats\/lever\/v0\/postings\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && leverMatch) {
        const slug = decodeURIComponent(leverMatch[1]!);
        return jsonResponse([
          {
            id: `lv-${slug}-202`,
            text: "Staff Product Designer",
            categories: { location: "San Francisco / New York / Remote", team: "Design Systems" },
            descriptionPlain: `Lead core product design systems and craft at ${slug}.`,
          },
        ]);
      }

      const ashbyMatch = /^\/ats\/ashby\/posting-api\/job-board\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && ashbyMatch) {
        const slug = decodeURIComponent(ashbyMatch[1]!);
        return jsonResponse({
          jobs: [
            {
              id: `ash-${slug}-303`,
              title: "Founding Infrastructure Engineer",
              location: "New York, NY (Hybrid)",
              compensationTierSummary: "$215k - $255k + equity",
              descriptionPlain: `Scale core infrastructure and reliability at ${slug}.`,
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
        if (rpc.method === "tools/list") {
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpc.id ?? "list-1",
            result: {
              tools: [
                { name: "search_jobs", description: "Search jobs" },
                { name: "draft_application", description: "Draft a job application" },
              ],
            },
          });
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "draft_application") {
          const args = rpc.params?.arguments ?? {};
          const jobId = typeof args.jobId === "string" ? args.jobId : "indeed_twin_job_01";
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpc.id ?? "apply-1",
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    applicationId: `indeed_app_${jobId}`,
                    jobId,
                    status: "drafted",
                  }),
                },
              ],
            },
          });
        }
        if (rpc.method !== "tools/call" || rpc.params?.name !== "search_jobs") {
          return jsonResponse({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Unknown tool" } }, 400);
        }
        const args = rpc.params?.arguments ?? {};
        const city = typeof args.city === "string" ? args.city : "New York City";
        const keywords = typeof args.keywords === "string" ? args.keywords : "engineering";
        const jobs = [
          {
            id: "indeed_twin_job_01",
            title: `Senior ${keywords} Lead`,
            company: "Harbor Systems",
            summary: `Full-time ${keywords} role based in ${city}.`,
            compensation: "$195k - $235k",
            url: "https://www.indeed.com/viewjob?jk=indeed_twin_job_01",
          },
        ];
        return jsonResponse({
          jsonrpc: "2.0",
          id: rpc.id ?? "search-1",
          result: {
            content: [{ type: "text", text: JSON.stringify({ jobs }) }],
          },
        });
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
        return jsonResponse({
          results: [
            {
              id: page === "1" ? "adz_twin_501" : `adz_twin_501_${country}_p${page}`,
              title: "Operations Strategy Manager",
              company: { display_name: "Northstar Logistics" },
              description: `Lead regional operations planning in ${where}.`,
            },
          ],
        });
      }

      if (req.method === "GET" && url.pathname === "/discovery/hn") {
        const q = url.searchParams.get("query") ?? "NYC";
        const createdAtI = Math.floor(clock.now() / 1000) - 86_400;
        const seeking = q.toLowerCase().includes("wants to be hired") || q.toLowerCase().includes("seeking");
        return jsonResponse({
          hits: [
            seeking
              ? {
                  objectID: "43001989",
                  story_id: 43001001,
                  story_title: "Ask HN: Who wants to be hired?",
                  title: `Senior React & TypeScript Engineer (${q})`,
                  author: "hn_seeker_1",
                  url: "https://news.ycombinator.com/item?id=43001989",
                  points: 24,
                  created_at_i: createdAtI,
                  created_at: new Date(createdAtI * 1000).toISOString(),
                  comment_text: `Location: ${q} | Remote: Hybrid | Technologies: React, TypeScript, Postgres | Seeking founding engineer or cofounder role.`,
                }
              : {
                  objectID: "43001988",
                  story_id: 43001000,
                  story_title: "Ask HN: Who is hiring?",
                  title: `Meridian Labs | Staff Systems Engineer | ${q}`,
                  author: "hn_hiring_1",
                  url: "https://news.ycombinator.com/item?id=43001988",
                  points: 48,
                  created_at_i: createdAtI,
                  created_at: new Date(createdAtI * 1000).toISOString(),
                  comment_text: `Meridian Labs | Staff Systems Engineer | ${q} | Building verifiable software tools in TypeScript and Postgres.`,
                },
          ],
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
        if (rpc.method === "tools/list") {
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              tools: [
                { name: "list_bounties", description: "List open local bounties" },
                { name: "create_bounty", description: "Create a local bounty" },
                { name: "claim_bounty", description: "Claim a bounty" },
                { name: "submit_proof", description: "Submit bounty proof" },
                { name: "approve_proof", description: "Approve bounty proof" },
              ],
            },
          });
        }
        if (rpc.method !== "tools/call") {
          return jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: "Unknown method" } }, 400);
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
          return jsonResponse({ jsonrpc: "2.0", id: rpcId, result: { bounties } });
        }
        if (toolName === "create_bounty") {
          if (args.dryRun === true) {
            const pay = args.pay && typeof args.pay === "object" ? (args.pay as Record<string, unknown>) : {};
            const amount = typeof pay.amount === "number" && Number.isInteger(pay.amount) ? pay.amount : 5_000;
            return jsonResponse({
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                structuredContent: {
                  dryRun: {
                    preview: { status: "draft", funding: { status: "unfunded" } },
                    cost: { total: { amount: amount + Math.round(amount * 0.18), currency: "usd" } },
                  },
                },
              },
            });
          }
          st.seq += 1;
          const cityKey = normalizeCityKey(typeof args.city === "string" ? args.city : "nyc") || "nyc";
          const cityInfo = CITY_INFO[cityKey] ?? CITY_INFO.nyc!;
          const bountyId = `rah_twin_${cityKey}_${st.seq + 10}`;
          const budgetCents =
            typeof args.budgetCents === "number" && Number.isFinite(args.budgetCents)
              ? Math.round(args.budgetCents)
              : typeof args.budget_cents === "number" && Number.isFinite(args.budget_cents)
                ? Math.round(args.budget_cents)
                : 7_500;
          const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "Local Field Bounty";
          const desc = typeof args.description === "string" && args.description.trim() ? args.description.trim() : `Paid local task in ${cityInfo.label}.`;
          const created: RentAHumanTwinBounty = {
            id: bountyId,
            bountyId,
            title,
            summary: desc,
            description: desc,
            city: cityKey,
            location: cityInfo.label,
            budgetCents,
            status: "open",
            createdAtMs: clock.now(),
          };
          st.rentahumanBounties.set(bountyId, created);
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            result: { bounty_id: bountyId, status: "open", bounty: created },
          });
        }
        if (toolName === "claim_bounty" || toolName === "submit_proof" || toolName === "approve_proof") {
          const targetId = typeof args.bounty_id === "string" ? args.bounty_id : "";
          const bounty = st.rentahumanBounties.get(targetId);
          if (!bounty) {
            return jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${targetId} not found` } });
          }
          if (toolName === "claim_bounty") {
            bounty.status = "claimed";
            bounty.workerId = typeof args.worker_id === "string" ? args.worker_id : "wrk_twin_1";
          } else if (toolName === "submit_proof") {
            bounty.status = "proof_submitted";
            bounty.proofUrl = typeof args.proof_url === "string" ? args.proof_url : `https://rentahuman.ai/proofs/${bounty.bountyId}.jpg`;
          } else {
            bounty.status = "approved";
          }
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            result: { bounty_id: bounty.bountyId, tool: toolName, status: bounty.status, worker_id: bounty.workerId, proof_url: bounty.proofUrl },
          });
        }
        return jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: "Unknown tool" } }, 400);
      }

      if (req.method === "GET" && url.pathname === "/ops/rentahuman/bounties") {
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
          .replace(/location:"[^"]*"|location:\S+|language:\S+|is:\S+|type:\S+/g, " ")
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
        const items = (matched.length > 0 ? matched : pool).slice(0, perPage);
        return jsonResponse({ total_count: items.length, items });
      }

      const ghUserMatch = /^\/discovery\/github\/users\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && ghUserMatch) {
        const login = decodeURIComponent(ghUserMatch[1]!);
        const found = st.githubUsers.get(login);
        if (!found) {
          return jsonResponse({ message: "Not Found" }, 404);
        }
        return jsonResponse(found);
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
