import { escapeXml, jsonResponse, parseJsonBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";

const DISCOVERY_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

const NY_PARTS_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatNyLocalTimestamp(ms: number): { localIso: string; datePath: string; dateStr: string; timeStr: string } {
  const parts = Object.fromEntries(
    NY_PARTS_FMT.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  const year = parts.year ?? "2026";
  const month = parts.month ?? "11";
  const day = parts.day ?? "01";
  const hour = parts.hour === "24" ? "00" : (parts.hour ?? "14");
  const minute = parts.minute ?? "00";
  const second = parts.second ?? "00";
  return {
    localIso: `${year}-${month}-${day}T${hour}:${minute}:${second}.000`,
    datePath: `${year}/${month}/${day}`,
    dateStr: `${year}-${month}-${day}`,
    timeStr: `${hour}:${minute}`,
  };
}

const MUNICIPAL_CITY_COORDS: Readonly<Record<string, string>> = {
  nyc: "40.7308, -73.9973",
  sf: "37.7694, -122.4862",
  la: "34.0837, -118.2702",
  chicago: "41.8826, -87.6226",
  miami: "25.7999, -80.1995",
  austin: "30.2669, -97.7729",
  london: "51.5245, -0.0754",
};

const MUNICIPAL_CITY_FALLBACK_LINKS: Readonly<Record<string, string>> = {
  nyc: "https://www.nycgovparks.org/events",
  sf: "https://data.sfgov.org/events",
  la: "https://data.lacity.org/events",
  chicago: "https://data.cityofchicago.org/events",
  miami: "https://www.miamidade.gov/events",
  austin: "https://data.austintexas.gov/events",
  london: "https://www.london.gov.uk/events",
};

function slugifyParkTitle(title: string, idx: number): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return slug || `park-event-${idx + 1}`;
}

function buildSocrataParkRows(
  ctx: ServiceContext,
  city: string,
  limit: number,
  nowMs: number,
): Array<Record<string, unknown>> {
  const normalized = city.toLowerCase();
  const l2 = getLayer2State(ctx.state);
  const seededParks = [...l2.events.values()].filter((e) => e.site === "parks" && e.city === normalized);
  const coords = MUNICIPAL_CITY_COORDS[normalized] ?? MUNICIPAL_CITY_COORDS.nyc!;
  const linkBase = MUNICIPAL_CITY_FALLBACK_LINKS[normalized] ?? MUNICIPAL_CITY_FALLBACK_LINKS.nyc!;

  if (seededParks.length > 0) {
    return seededParks.slice(0, limit).map((e, i) => {
      const startMs =
        e.startsAtMs > nowMs && e.startsAtMs <= nowMs + 13 * 86_400_000
          ? e.startsAtMs
          : nowMs + (i + 2) * 86_400_000;
      const endMs = e.endsAtMs > startMs ? e.endsAtMs : startMs + 7_200_000;
      const startFmt = formatNyLocalTimestamp(startMs);
      const endFmt = formatNyLocalTimestamp(endMs);
      const guid = String(900_000 + ctx.state.seed * 100 + i + 1);
      const slug = slugifyParkTitle(e.title, i);
      const officialUrl =
        normalized === "nyc"
          ? `https://www.nycgovparks.org/events/${startFmt.datePath}/${slug}`
          : `${linkBase}/${slug}`;
      const cats = e.tags.length > 0 ? e.tags.join("|") : "Free|Outdoors|Community";
      const desc = `Open to all ages. ${e.description}`;
      return {
        guid,
        event_id: e.id,
        link: { url: officialUrl },
        title: e.title,
        description: desc,
        location: e.venueName,
        parknames: e.venueName,
        location_description: `${e.venueAddress} (${e.neighborhood})`,
        starttime: startFmt.localIso,
        endtime: endFmt.localIso,
        date: startFmt.dateStr,
        start_time: startFmt.timeStr,
        end_time: endFmt.timeStr,
        cost_free: e.priceCents === 0 ? "1" : "0",
        categories: cats,
        coordinates: coords,
        all_ages: e.vettedAllAges,
        city: e.city,
        url: officialUrl,
      };
    });
  }

  const venues = CITY_VENUES[normalized] ?? CITY_VENUES.nyc!;
  return venues.slice(0, limit).map((v, i) => {
    const startMs = nowMs + (i + 2) * 86_400_000;
    const endMs = startMs + 7_200_000;
    const startFmt = formatNyLocalTimestamp(startMs);
    const endFmt = formatNyLocalTimestamp(endMs);
    const guid = String(910_000 + ctx.state.seed * 100 + i + 1);
    const title = `${v.neighborhood} Community Park Walk & Coffee #${i + 1}`;
    const slug = slugifyParkTitle(title, i);
    const officialUrl =
      normalized === "nyc"
        ? `https://www.nycgovparks.org/events/${startFmt.datePath}/${slug}`
        : `${linkBase}/${slug}`;
    return {
      guid,
      event_id: `muni_${normalized}_${i + 1}`,
      link: { url: officialUrl },
      title,
      description: `Open to all ages. Free public gathering near ${v.name} in ${v.neighborhood}.`,
      location: v.name,
      parknames: `${v.neighborhood} Public Plaza`,
      location_description: `${v.address} (${v.neighborhood})`,
      starttime: startFmt.localIso,
      endtime: endFmt.localIso,
      date: startFmt.dateStr,
      start_time: startFmt.timeStr,
      end_time: endFmt.timeStr,
      cost_free: "1",
      categories: "Free|Outdoors|Community",
      coordinates: coords,
      all_ages: true,
      city: normalized,
      url: officialUrl,
    };
  });
}

const CITY_VENUES: Record<string, Array<{ name: string; neighborhood: string; address: string; category: string }>> = {
  nyc: [
    { name: "Bleecker Roasters", neighborhood: "West Village", address: "148 Bleecker St", category: "coffee_shop" },
    { name: "Prospect Books & Tea", neighborhood: "Park Slope", address: "312 7th Ave", category: "bookstore_cafe" },
    { name: "Dimes Square Listening Bar", neighborhood: "Lower East Side", address: "84 Canal St", category: "community_space" },
  ],
  sf: [
    { name: "Valencia Foundry Coffee", neighborhood: "Mission", address: "840 Valencia St", category: "coffee_shop" },
    { name: "North Beach Espresso Club", neighborhood: "North Beach", address: "1420 Grant Ave", category: "cafe" },
  ],
  la: [
    { name: "Silver Lake Vinyl Cafe", neighborhood: "Silver Lake", address: "3510 Sunset Blvd", category: "coffee_shop" },
    { name: "Echo Park Listening Room", neighborhood: "Echo Park", address: "1820 Sunset Blvd", category: "community_space" },
  ],
  chicago: [
    { name: "Logan Square Hearth", neighborhood: "Logan Square", address: "2522 N Milwaukee Ave", category: "cafe" },
    { name: "Wicker Park Press Coffee", neighborhood: "Wicker Park", address: "1544 N Damen Ave", category: "coffee_shop" },
  ],
  miami: [
    { name: "Wynwood Courtyard Roasters", neighborhood: "Wynwood", address: "261 NW 26th St", category: "coffee_shop" },
    { name: "Brickell Social Espresso", neighborhood: "Brickell", address: "900 S Miami Ave", category: "cafe" },
  ],
  austin: [
    { name: "East Sixth Analog Coffee", neighborhood: "East Austin", address: "1704 E 6th St", category: "coffee_shop" },
    { name: "South Congress Book & Brew", neighborhood: "South Congress", address: "1512 S Congress Ave", category: "bookstore_cafe" },
  ],
  london: [
    { name: "Shoreditch Press Cafe", neighborhood: "Shoreditch", address: "42 Redchurch St", category: "coffee_shop" },
    { name: "Soho Vinyl & Tea", neighborhood: "Soho", address: "19 Berwick St", category: "community_space" },
  ],
};

function buildCityOpenDataRows(
  city: string,
  limit: number,
  nowMs: number,
): Array<Record<string, unknown>> {
  const normalized = city.toLowerCase();
  const venues = CITY_VENUES[normalized] ?? CITY_VENUES.nyc!;
  return venues.slice(0, limit).map((v, i) => {
    if (normalized === "nyc") {
      return {
        camis: `NYC-${1000 + i}`,
        dba: v.name,
        boro: v.neighborhood,
        street: v.address,
        cuisine_description: v.category,
        grade: "A",
        phone: `21255501${String(10 + i).padStart(2, "0")}`,
        inspection_date: new Date(nowMs - 86_400_000).toISOString(),
      };
    }
    if (normalized === "sf") {
      return {
        business_id: `SF-${1000 + i}`,
        business_name: v.name,
        business_address: v.address,
        business_city: "San Francisco",
        business_postal_code: "94110",
        business_phone_number: `41555501${String(10 + i).padStart(2, "0")}`,
        inspection_score: "96",
      };
    }
    if (normalized === "la") {
      return {
        location_account: `LA-${1000 + i}`,
        dba_name: v.name,
        business_name: v.name,
        street_address: v.address,
        city: "Los Angeles",
        zip_code: "90026",
        primary_naics_description: v.category,
      };
    }
    if (normalized === "chicago") {
      return {
        inspection_id: `CHI-${1000 + i}`,
        license_id: `CHI-LIC-${1000 + i}`,
        dba_name: v.name,
        doing_business_as_name: v.name,
        address: v.address,
        city: "Chicago",
        zip: "60647",
        zip_code: "60647",
        facility_type: v.category,
        license_description: "Tavern / Cafe",
        results: "Pass",
        license_status: "AAI",
      };
    }
    if (normalized === "miami") {
      return {
        permit_id: `MIA-${1000 + i}`,
        business_name: v.name,
        address: v.address,
        city: "Miami",
        zip_code: "33127",
        category: v.category,
      };
    }
    if (normalized === "london") {
      return {
        fhrs_id: `LDN-${1000 + i}`,
        business_name: v.name,
        address_line_1: v.address,
        post_code: "E2 7DP",
        rating_value: "5",
        business_type: v.category,
      };
    }
    return {
      facility_id: `ATX-${1000 + i}`,
      restaurant_name: v.name,
      address: v.address,
      zip_code: "78702",
      score: "95",
    };
  });
}

const MUNICIPAL_CITY_FIXTURES: Record<string, Array<{
  guid: string;
  title: string;
  description: string;
  location: string;
  parknames: string;
  categories: string;
  link: string;
  coordinates: string;
}>> = {
  nyc: [
    {
      guid: "muni-nyc-1",
      title: "Bryant Park Chess & Sketch Afternoon",
      description: "Free outdoor community chess and sketching tables in Bryant Park.",
      location: "Bryant Park Lawn",
      parknames: "Bryant Park",
      categories: "Community|Arts & Culture",
      link: "https://www.nycgovparks.org/events/bryant-park-chess",
      coordinates: "40.7536,-73.9832",
    },
    {
      guid: "muni-nyc-2",
      title: "Central Park Birding Walk",
      description: "Guided beginner bird watching walk along the Ramble.",
      location: "Central Park Boathouse",
      parknames: "Central Park",
      categories: "Nature|Walking",
      link: "https://www.nycgovparks.org/events/central-park-birding",
      coordinates: "40.7751,-73.9688",
    },
  ],
  sf: [
    {
      guid: "muni-sf-1",
      title: "Golden Gate Park Botanical Stroll",
      description: "All-ages neighborhood botanical walk through Strybing Arboretum.",
      location: "Golden Gate Park Conservatory",
      parknames: "Golden Gate Park",
      categories: "Nature|Parks",
      link: "https://data.sfgov.org/events/ggp-botanical-stroll",
      coordinates: "37.7694,-122.4862",
    },
    {
      guid: "muni-sf-2",
      title: "Civic Center Public Library Book Swap",
      description: "Community afternoon book exchange at San Francisco Main Library.",
      location: "SF Main Library Plaza",
      parknames: "Civic Center Plaza",
      categories: "Books|Community",
      link: "https://data.sfgov.org/events/main-library-book-swap",
      coordinates: "37.7791,-122.4158",
    },
  ],
  la: [
    {
      guid: "muni-la-1",
      title: "Griffith Observatory Sunset Astronomy Talk",
      description: "Free public stargazing and astronomy lecture on the west lawn.",
      location: "Griffith Observatory Lawn",
      parknames: "Griffith Park",
      categories: "Science|Outdoors",
      link: "https://data.lacity.org/events/griffith-astronomy",
      coordinates: "34.1184,-118.3004",
    },
    {
      guid: "muni-la-2",
      title: "Echo Park Lake Morning Paddle & Sketch",
      description: "Community drawing circle and lakeside walk for all ages.",
      location: "Echo Park Lake Boathouse",
      parknames: "Echo Park",
      categories: "Arts|Parks",
      link: "https://data.lacity.org/events/echo-park-sketch",
      coordinates: "34.0728,-118.2606",
    },
  ],
  chicago: [
    {
      guid: "muni-chi-1",
      title: "Millennium Park Acoustic Courtyard Concert",
      description: "Free all-ages chamber ensemble performance at Pritzker Pavilion.",
      location: "Millennium Park Pritzker Pavilion",
      parknames: "Millennium Park",
      categories: "Music|Community",
      link: "https://data.cityofchicago.org/events/millennium-park-concert",
      coordinates: "41.8826,-87.6226",
    },
    {
      guid: "muni-chi-2",
      title: "Lincoln Park Conservatory Plant Tour",
      description: "Guided afternoon tour of the fern room and orchid house.",
      location: "Lincoln Park Conservatory",
      parknames: "Lincoln Park",
      categories: "Nature|Education",
      link: "https://data.cityofchicago.org/events/lincoln-park-conservatory",
      coordinates: "41.9244,-87.6355",
    },
  ],
  miami: [
    {
      guid: "muni-mia-1",
      title: "Bayfront Park Morning Yoga & Coffee Walk",
      description: "Open-air community stretch and waterfront walk along Biscayne Bay.",
      location: "Bayfront Park Amphitheater Lawn",
      parknames: "Bayfront Park",
      categories: "Fitness|Parks",
      link: "https://www.miamidade.gov/events/bayfront-morning-walk",
      coordinates: "25.7753,-80.1859",
    },
    {
      guid: "muni-mia-2",
      title: "Vizcaya Village Farmers Market & Crafts",
      description: "All-ages Sunday market with local crafts and historic garden stroll.",
      location: "Vizcaya Village Plaza",
      parknames: "Vizcaya Museum & Gardens",
      categories: "Community|Culture",
      link: "https://www.miamidade.gov/events/vizcaya-village-market",
      coordinates: "25.7444,-80.2105",
    },
  ],
  austin: [
    {
      guid: "muni-atx-1",
      title: "Zilker Botanical Garden Morning Walk",
      description: "Free community walk and coffee meet at Zilker Park.",
      location: "Zilker Botanical Garden",
      parknames: "Zilker Metropolitan Park",
      categories: "Nature|Community",
      link: "https://data.austintexas.gov/events/zilker-botanical-walk",
      coordinates: "30.2697,-97.7729",
    },
    {
      guid: "muni-atx-2",
      title: "Lady Bird Lake Trail Sketch Circle",
      description: "All-ages outdoor sketching and trail meetup along Lady Bird Lake.",
      location: "Auditorium Shores Lawn",
      parknames: "Lady Bird Lake",
      categories: "Arts|Parks",
      link: "https://data.austintexas.gov/events/lady-bird-sketch",
      coordinates: "30.2625,-97.7528",
    },
  ],
};

function formatNyLocalIso(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}.000`;
}

function formatNyDateSlash(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "01";
  return `${get("year")}/${get("month")}/${get("day")}`;
}

export async function handleDiscoveryRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/discovery/") && !path.startsWith("/municipal/")) return null;

  const nowMs = ctx.registry.clock.now();
  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "discovery",
    `${req.method}:${path.split("/").slice(0, 3).join("/")}`,
    path,
    nowMs,
    DISCOVERY_RATE_LIMIT,
  );
  const rateHeaders: Record<string, string> = {
    "x-ratelimit-limit": String(rl.result.limit),
    "x-ratelimit-remaining": String(rl.result.remaining),
    "x-ratelimit-reset": String(rl.result.resetAtSec),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = {
    limit: rl.result.limit,
    remaining: rl.result.remaining,
    resetAtSec: rl.result.resetAtSec,
  };

  if (!rl.result.allowed) {
    return {
      service: "discovery",
      response: jsonResponse(
        { error: "rate_limit_exceeded", message: "Discovery rate limit exceeded", retry_after: rl.result.retryAfterSec },
        429,
        rateHeaders,
      ),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? url.searchParams.get("$limit") ?? 10) || 10));

  if (path === "/discovery/meetup" || path.startsWith("/discovery/meetup/")) {
    if (req.method !== "POST" && req.method !== "GET") {
      return { service: "discovery", response: jsonResponse({ error: "method_not_allowed" }, 405, rateHeaders), rateLimit: rateMeta };
    }
    const body = req.method === "POST" ? await parseJsonBody(req) : {};
    const queryStr = typeof body.query === "string" ? body.query : "";
    const variables = body.variables && typeof body.variables === "object" && !Array.isArray(body.variables)
      ? (body.variables as Record<string, unknown>)
      : {};
    const filter = variables.filter && typeof variables.filter === "object" && !Array.isArray(variables.filter)
      ? (variables.filter as Record<string, unknown>)
      : {};
    const city = (
      typeof filter.city === "string" && filter.city.trim()
        ? filter.city.trim()
        : url.searchParams.get("city") ?? "nyc"
    ).toLowerCase();
    if (queryStr.includes("eventSearch")) {
      const edges = Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
        node: {
          id: `meetup_${ctx.state.seed}_${i + 1}`,
          title: `${city.toUpperCase()} Neighborhood Founders & Coffee Meetup #${i + 1}`,
          eventUrl: `https://www.meetup.com/${city}-builders/events/${100_000 + i}/`,
          dateTime: new Date(nowMs + (i + 2) * 86_400_000).toISOString(),
          description: `Weekly small-group public meetup in ${city.toUpperCase()} for builders and friends.`,
          rsvps: { totalCount: 18 + i * 6 },
          group: { name: `${city.toUpperCase()} Builders Club`, urlname: `${city}-builders` },
          venue: { name: `Local Roasters #${i + 1}` },
        },
      }));
      return {
        service: "discovery",
        response: jsonResponse({ data: { eventSearch: { edges } } }, 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    const edges = Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
      node: {
        result: {
          id: `meetup_${ctx.state.seed}_${i + 1}`,
          title: `${city.toUpperCase()} Neighborhood Founders & Coffee Meetup #${i + 1}`,
          eventUrl: `https://www.meetup.com/${city}-builders/events/${100_000 + i}/`,
          dateTime: new Date(nowMs + (i + 2) * 86_400_000).toISOString(),
          description: `Weekly small-group public meetup in ${city.toUpperCase()} for builders and friends.`,
          going: 18 + i * 6,
          group: { name: `${city.toUpperCase()} Builders Club`, urlname: `${city}-builders`, city },
          venue: { name: `Local Roasters #${i + 1}`, city },
        },
      },
    }));
    return {
      service: "discovery",
      response: jsonResponse({ data: { keywordSearch: { edges } } }, 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  if (req.method !== "GET") {
    return { service: "discovery", response: jsonResponse({ error: "method_not_allowed" }, 405, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/hn") {
    const query = url.searchParams.get("query") ?? "nyc";
    const hits = Array.from({ length: Math.min(limit, 5) }, (_, i) => ({
      objectID: `hn_${ctx.state.seed}_${i + 1}`,
      title: `${query} builders meetup & local community thread #${i + 1}`,
      author: `builder_${ctx.state.seed}_${i + 1}`,
      url: `https://news.ycombinator.com/item?id=${40_000_000 + i}`,
      points: 45 + i * 18,
      created_at: new Date(nowMs - (i + 1) * 3_600_000).toISOString(),
    }));
    return { service: "discovery", response: jsonResponse({ hits }, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/github") {
    const q = url.searchParams.get("q") ?? "location:NYC";
    const items = Array.from({ length: Math.min(limit, 5) }, (_, i) => ({
      id: 1000 + i,
      login: `oss_maintainer_${ctx.state.seed}_${i + 1}`,
      html_url: `https://github.com/oss_maintainer_${ctx.state.seed}_${i + 1}`,
      bio: `Principal engineer in ${q}`,
      followers: 240 + i * 85,
      public_repos: 18 + i * 4,
    }));
    return { service: "discovery", response: jsonResponse({ total_count: items.length, items }, 200, rateHeaders), rateLimit: rateMeta };
  }

  const ghUserMatch = /^\/discovery\/github\/users\/([^/]+)$/.exec(path);
  if (ghUserMatch) {
    const login = decodeURIComponent(ghUserMatch[1]!);
    return {
      service: "discovery",
      response: jsonResponse(
        {
          id: 9001,
          login,
          name: login.replace(/[_-]+/g, " "),
          company: "@meridian-systems",
          blog: `https://${login}.example`,
          location: "New York, NY",
          email: `${login}@meridian.example`,
          bio: "Open-source maintainer and local NYC builder.",
          followers: 420,
          public_repos: 34,
          html_url: `https://github.com/${login}`,
        },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/arxiv") {
    const q = url.searchParams.get("search_query") ?? "cs.AI";
    const entries = Array.from({ length: Math.min(limit, 3) }, (_, i) => {
      const entryIso = new Date(nowMs - (i + 1) * 86_400_000).toISOString();
      const entryUrl = `http://arxiv.org/abs/2611.000${i + 1}`;
      return `<entry><id>${entryUrl}</id><updated>${entryIso}</updated><published>${entryIso}</published><title>${escapeXml(`Local Graph Coordination ${i + 1} (${q})`)}</title><author><name>Dr. Maya Patel ${i + 1}</name></author><summary>Research paper summary for ${escapeXml(q)}.</summary><link href="${entryUrl}" rel="alternate" type="text/html"/></entry>`;
    }).join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
    return {
      service: "discovery",
      response: new Response(xml, {
        status: 200,
        headers: { "content-type": "application/atom+xml; charset=utf-8", ...rateHeaders },
      }),
      rateLimit: rateMeta,
    };
  }

  const redditMatch = /^\/discovery\/reddit\/r\/([^/]+)\/new\.json$/.exec(path);
  if (redditMatch) {
    const sub = redditMatch[1]!;
    const children = Array.from({ length: Math.min(limit, 4) }, (_, i) => ({
      kind: "t3",
      data: {
        id: `disc_rd_${ctx.state.seed}_${i + 1}`,
        subreddit: sub,
        title: `Looking for weekend coffee & running friends in r/${sub} #${i + 1}`,
        selftext: "Moved here recently and want to meet people offline.",
        author: `local_redditor_${i + 1}`,
        created_utc: Math.floor((nowMs - (i + 1) * 7_200_000) / 1000),
        permalink: `/r/${sub}/comments/disc_rd_${i + 1}/post/`,
      },
    }));
    return { service: "discovery", response: jsonResponse({ kind: "Listing", data: { children } }, 200, rateHeaders), rateLimit: rateMeta };
  }

  const openDataMatch = /^\/discovery\/opendata\/([^/]+)$/.exec(path);
  if (openDataMatch || path === "/discovery/nyc_open_data") {
    const city = (openDataMatch?.[1] ?? url.searchParams.get("city") ?? "nyc").toLowerCase();
    const rows = buildCityOpenDataRows(city, limit, nowMs);
    return { service: "discovery", response: jsonResponse(rows, 200, rateHeaders), rateLimit: rateMeta };
  }

  const municipalMatch = /^\/municipal\/([^/]+?)(?:\.json)?$/.exec(path);
  if (municipalMatch) {
    const city = decodeURIComponent(municipalMatch[1]!).toLowerCase();
    const rows = buildSocrataParkRows(ctx, city, limit, nowMs);
    return { service: "discovery", response: jsonResponse(rows, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/nyc-parks" || path === "/discovery/nyc_parks") {
    const parks = buildSocrataParkRows(ctx, "nyc", limit, nowMs);
    return { service: "discovery", response: jsonResponse(parks, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (
    path === "/discovery/nys_sla" ||
    path === "/discovery/nys-sla" ||
    path === "/discovery/nys_sla_pending" ||
    path === "/discovery/nys-sla-pending"
  ) {
    const venues = CITY_VENUES.nyc!;
    const isPending = path === "/discovery/nys_sla_pending" || path === "/discovery/nys-sla-pending";
    const rows = venues.slice(0, limit).map((v, i) => ({
      license_serial_number: `SLA-${ctx.state.seed}-${2000 + i}`,
      dba_name: v.name,
      premises_name: v.name,
      actual_address_of_premises_address1: v.address,
      city: "New York",
      county_name_desc: "NEW YORK",
      zip: "10014",
      license_type_code: "OP",
      method_of_operation: "Cocktail Bar / Lounge",
      ...(isPending ? { principal_name: `Alex Rivera ${i + 1}`, license_status: "Pending" } : {}),
      filing_date: new Date(nowMs - 5 * 86_400_000).toISOString().slice(0, 10),
    }));
    return { service: "discovery", response: jsonResponse(rows, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/city_open_data") {
    const host = (url.searchParams.get("host") ?? "").toLowerCase();
    const city = host.includes("sfgov")
      ? "sf"
      : host.includes("lacity")
        ? "la"
        : host.includes("chicago")
          ? "chicago"
          : host.includes("austin")
            ? "austin"
            : host.includes("miami")
              ? "miami"
              : host.includes("london")
                ? "london"
                : host.includes("cityofnewyork")
                  ? "nyc"
                  : (url.searchParams.get("city") ?? "sf").toLowerCase();
    const rows = buildCityOpenDataRows(city, limit, nowMs);
    return { service: "discovery", response: jsonResponse(rows, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/youtube" || path === "/discovery/youtube-rss") {
    const channelId = url.searchParams.get("channel_id") ?? "UCmockstreet01";
    const entries = Array.from({ length: Math.min(limit, 3) }, (_, i) =>
      `<entry><yt:videoId>vid_${ctx.state.seed}_${i + 1}</yt:videoId><yt:channelId>${escapeXml(channelId)}</yt:channelId><title>${escapeXml(`NYC Street Interview: Dating & Friends #${i + 1}`)}</title><author><name>StreetVox NYC</name></author><link rel="alternate" href="https://www.youtube.com/watch?v=vid_${ctx.state.seed}_${i + 1}"/><media:group><media:description>Candid West Village sidewalk street interview.</media:description><media:community><media:statistics views="${24000 + i * 5000}"/></media:community></media:group></entry>`,
    ).join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><title>StreetVox NYC</title><yt:channelId>${escapeXml(channelId)}</yt:channelId>${entries}</feed>`;
    return {
      service: "discovery",
      response: new Response(xml, {
        status: 200,
        headers: { "content-type": "application/atom+xml; charset=utf-8", ...rateHeaders },
      }),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/partiful" || path.startsWith("/discovery/partiful/")) {
    const slug = path.replace(/^\/discovery\/partiful\/?/, "") || "demo-event";
    const jsonLd = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Event",
      name: `Neighborhood Coffee & Walk (${slug})`,
      startDate: new Date(nowMs + 2 * 86_400_000).toISOString(),
      location: { "@type": "Place", name: "West Village Public Cafe" },
      organizer: { "@type": "Person", name: "Maya Host" },
      description: "Small 18+ local coffee meetup in West Village.",
    });
    const html = `<!doctype html><html><head><title>Partiful Event</title><script type="application/ld+json">${jsonLd}</script></head><body></body></html>`;
    return {
      service: "discovery",
      response: new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", ...rateHeaders },
      }),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/openalex") {
    const results = Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
      id: `https://openalex.org/A${5000 + i}`,
      display_name: `Prof. Jordan Kim ${i + 1}`,
      orcid: `https://orcid.org/0000-0002-1825-000${i + 1}`,
      works_count: 42 + i * 10,
      cited_by_count: 1800 + i * 400,
      last_known_institutions: [
        {
          id: `https://openalex.org/I${100 + i}`,
          display_name: i === 0 ? "New York University" : "Columbia University",
          country_code: "US",
          type: "education",
        },
      ],
    }));
    return { service: "discovery", response: jsonResponse({ results }, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/sec") {
    const hits = Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
      _id: `formd_${ctx.state.seed}_${i + 1}`,
      _source: {
        ciks: [`000190000${i + 1}`],
        display_names: [`Acme Labs ${i + 1} Inc.`],
        entity_name: `Acme Labs ${i + 1} Inc.`,
        biz_locations: ["New York, NY"],
        form: "D",
        file_date: new Date(nowMs - 86_400_000).toISOString().slice(0, 10),
      },
    }));
    return { service: "discovery", response: jsonResponse({ hits: { hits } }, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/propublica") {
    const organizations = Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
      ein: 120000000 + i,
      name: `Local Arts & Community Foundation ${i + 1}`,
      city: "New York",
      state: "NY",
    }));
    return { service: "discovery", response: jsonResponse({ organizations }, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/clinicaltrials") {
    const studies = Array.from({ length: Math.min(limit, 2) }, (_, i) => ({
      protocolSection: {
        identificationModule: { nctId: `NCT0900000${i + 1}`, briefTitle: `Longevity Study ${i + 1}` },
        contactsLocationsModule: { overallOfficials: [{ name: `Dr. Elena Vance ${i + 1}`, affiliation: "NYC Medical Center" }] },
      },
    }));
    return { service: "discovery", response: jsonResponse({ studies }, 200, rateHeaders), rateLimit: rateMeta };
  }

  const evtMatch = /^\/discovery\/(luma|eventbrite)(?:\/(.*))?$/.exec(path);
  if (evtMatch) {
    const source = evtMatch[1]!;
    const rawTail = (evtMatch[2] ?? "nyc").toLowerCase();
    const city = rawTail.includes("san-francisco") || rawTail === "sf"
      ? "sf"
      : rawTail.includes("los-angeles") || rawTail === "la"
        ? "la"
        : rawTail.includes("chicago")
          ? "chicago"
          : rawTail.includes("miami")
            ? "miami"
            : rawTail.includes("austin")
              ? "austin"
              : rawTail.includes("london")
                ? "london"
                : rawTail.includes("new-york") || rawTail === "nyc"
                  ? "nyc"
                  : rawTail.split("/")[0] || "nyc";
    return {
      service: "discovery",
      response: jsonResponse(
        {
          source,
          city,
          events: [
            { id: `${source}_${city}_1`, name: `${city.toUpperCase()} Founders & Creators Salon`, start_at: new Date(nowMs + 2 * 86_400_000).toISOString() },
            { id: `${source}_${city}_2`, name: `${city.toUpperCase()} Sunday Coffee Run`, start_at: new Date(nowMs + 3 * 86_400_000).toISOString() },
          ],
        },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
  }

  return { service: "discovery", response: jsonResponse({ error: `Unhandled discovery route ${path}` }, 404, rateHeaders), rateLimit: rateMeta };
}
