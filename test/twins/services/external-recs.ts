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

  interface ExternalRecsState {
    partifulEvents: Map<string, PartifulTwinEvent>;
  }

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

  const store = new NamespaceStore<ExternalRecsState>(() => ({
    partifulEvents: makeDefaultPartiful(),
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
        return jsonResponse({
          hits: [
            {
              objectID: "43001988",
              created_at_i: createdAtI,
              created_at: new Date(createdAtI * 1000).toISOString(),
              comment_text: `Meridian Labs | Staff Systems Engineer | ${q} | Building verifiable software tools in TypeScript and Postgres.`,
            },
          ],
        });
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
