import { escapeXml, jsonResponse, parseJsonBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import { buildHnAlgoliaSearchPayload } from "./jobs.ts";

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
      const iso = new Date(nowMs - 86_400_000).toISOString();
      return {
        camis: `NYC-${1000 + i}`,
        dba: v.name,
        boro: v.neighborhood,
        street: v.address,
        zipcode: "10014",
        cuisine_description: v.category,
        grade: "A",
        grade_date: iso,
        record_date: iso,
        inspection_date: iso,
        inspection_type: "Cycle Inspection / Initial Inspection",
        action: "Violations were cited in the following area(s).",
        violation_code: "10F",
        violation_description: "Non-food contact surface improperly constructed.",
        critical_flag: "Not Critical",
        score: "8",
        phone: `21255501${String(10 + i).padStart(2, "0")}`,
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

const MUNICIPAL_CITY_EVENTS: Record<string, Array<{ id: string; title: string; venue: string; description: string; categories: string; link: string }>> = {
  nyc: [
    { id: "nyc-muni-1", title: "Prospect Park Saturday Community Run & Walk", venue: "Prospect Park Grand Army Plaza", description: "Free all-ages community morning run and coffee walk.", categories: "Fitness, Parks, Free", link: "https://www.nycgovparks.org/events/prospect-park-run" },
    { id: "nyc-muni-2", title: "Bryant Park Reading Room Book Swap", venue: "Bryant Park Reading Room", description: "Public outdoor book exchange and reading circle.", categories: "Books, Community, Free", link: "https://www.nycgovparks.org/events/bryant-park-books" },
  ],
  sf: [
    { id: "sf-muni-1", title: "Golden Gate Park Botanical Stroll", venue: "Golden Gate Park Conservatory", description: "Guided weekend neighborhood walk through the gardens.", categories: "Outdoors, Community, Free", link: "https://data.sfgov.org/events/ggp-stroll" },
  ],
  la: [
    { id: "la-muni-1", title: "Griffith Park Sunset Trail Meetup", venue: "Griffith Observatory Lawn", description: "All-ages community sunset walk with local trail volunteers.", categories: "Hiking, Outdoors, Free", link: "https://data.lacity.org/events/griffith-sunset" },
  ],
  chicago: [
    { id: "chi-muni-1", title: "Millennium Park Acoustic Lawn Concert", venue: "Jay Pritzker Pavilion", description: "Free civic summer evening lawn concert.", categories: "Music, Arts, Free", link: "https://data.cityofchicago.org/events/millennium-lawn" },
  ],
  austin: [
    { id: "atx-muni-1", title: "Zilker Park Zilker Hillside Community Picnic", venue: "Zilker Metropolitan Park", description: "Public all-ages neighborhood picnic and acoustic jam.", categories: "Parks, Community, Free", link: "https://data.austintexas.gov/events/zilker-picnic" },
  ],
  miami: [
    { id: "mia-muni-1", title: "Bayfront Park Morning Yoga & Walk", venue: "Bayfront Park Lawn", description: "Free public waterfront stretch and community walk.", categories: "Wellness, Parks, Free", link: "https://www.miamidade.gov/events/bayfront-morning" },
  ],
};

function buildMunicipalEventRows(city: string, limit: number, nowMs: number): Array<Record<string, unknown>> {
  const normalized = city.toLowerCase();
  const base = MUNICIPAL_CITY_EVENTS[normalized] ?? MUNICIPAL_CITY_EVENTS.nyc!;
  return base.slice(0, limit).map((ev, idx) => {
    const startMs = nowMs + (idx + 2) * 86_400_000;
    const endMs = startMs + 7_200_000;
    return {
      guid: ev.id,
      event_id: ev.id,
      title: ev.title,
      description: ev.description,
      location: ev.venue,
      categories: ev.categories,
      starttime: new Date(startMs).toISOString(),
      endtime: new Date(endMs).toISOString(),
      link: ev.link,
    };
  });
}

export async function handleDiscoveryRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const isMunicipal = /^\/municipal\/([^/]+?)(?:\.json)?$/.test(path);
  const isPublicEvents = path.startsWith("/public-events/");
  if (!path.startsWith("/discovery/") && !isMunicipal && !isPublicEvents) return null;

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
    const l2 = getLayer2State(ctx.state);
    const meetupEvents = [...l2.events.values()]
      .filter((e) => e.site === "meetup" && (!city || e.city === city))
      .slice(0, limit);
    const fallbackEvents =
      meetupEvents.length > 0
        ? meetupEvents
        : Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
            id: `meetup_${ctx.state.seed}_${i + 1}`,
            city,
            title: `${city.toUpperCase()} Neighborhood Founders & Coffee Meetup #${i + 1}`,
            url: `https://www.meetup.com/${city}-builders/events/${100_000 + i}/`,
            startsAtMs: nowMs + (i + 2) * 86_400_000,
            description: `Weekly small-group public meetup in ${city.toUpperCase()} for builders and friends.`,
            venueName: `Local Roasters #${i + 1}`,
            guests: [],
          }));
    if (queryStr.includes("eventSearch")) {
      const edges = fallbackEvents.map((e, i) => ({
        node: {
          id: e.id,
          title: e.title,
          eventUrl: e.url,
          dateTime: new Date(e.startsAtMs).toISOString(),
          description: e.description,
          rsvps: { totalCount: Math.max(e.guests.length, 18 + i * 6) },
          group: { name: `${city.toUpperCase()} Builders Club`, urlname: `${city}-builders` },
          venue: { name: e.venueName },
        },
      }));
      return {
        service: "discovery",
        response: jsonResponse({ data: { eventSearch: { edges } } }, 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    const edges = fallbackEvents.map((e, i) => ({
      node: {
        result: {
          id: e.id,
          title: e.title,
          eventUrl: e.url,
          dateTime: new Date(e.startsAtMs).toISOString(),
          description: e.description,
          going: Math.max(e.guests.length, 18 + i * 6),
          group: { name: `${city.toUpperCase()} Builders Club`, urlname: `${city}-builders`, city },
          venue: { name: e.venueName, city },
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

  if (
    path === "/discovery/hn" ||
    path === "/discovery/hn/api/v1/search" ||
    path === "/discovery/hn/api/v1/search_by_date"
  ) {
    const payload = buildHnAlgoliaSearchPayload(ctx, url, limit);
    return {
      service: "discovery",
      response: jsonResponse(payload, 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/github" || path === "/discovery/github/search/users") {
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const ghPerPage = Math.max(
      1,
      Math.min(100, Number(url.searchParams.get("per_page") ?? url.searchParams.get("limit") ?? limit) || limit),
    );
    const l2 = getLayer2State(ctx.state);
    const allUsers = [...l2.githubUsers.values()];
    const cleaned = q
      .replace(/location:|language:|is:|type:|in:/g, " ")
      .split(/[\s,+"]+/)
      .filter((t) => t.length >= 2);
    const matched = allUsers.filter((u) => {
      if (cleaned.length === 0) return true;
      const hay = `${u.city} ${u.location} ${u.bio} ${u.skills.join(" ")} ${u.login}`.toLowerCase();
      return cleaned.some((t) => hay.includes(t));
    });
    const chosen = (matched.length > 0 ? matched : allUsers).slice(0, ghPerPage);
    const items = chosen.map((u) => ({
      login: u.login,
      id: u.id,
      node_id: `MDQ6VXNlcj${u.id}`,
      avatar_url: `https://avatars.githubusercontent.com/u/${u.id}?v=4`,
      gravatar_id: "",
      url: `https://api.github.com/users/${u.login}`,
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
    return {
      service: "discovery",
      response: jsonResponse(
        { total_count: matched.length > 0 ? matched.length : allUsers.length, incomplete_results: false, items },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
  }

  const ghUserMatch = /^\/discovery\/github\/users\/([^/]+)$/.exec(path);
  if (ghUserMatch) {
    const login = decodeURIComponent(ghUserMatch[1]!);
    const loginLower = login.toLowerCase();
    const l2 = getLayer2State(ctx.state);
    const found =
      l2.githubUsers.get(login) ??
      [...l2.githubUsers.values()].find((u) => u.login.toLowerCase() === loginLower);
    if (!found) {
      return {
        service: "discovery",
        response: jsonResponse(
          {
            message: "Not Found",
            documentation_url: "https://docs.github.com/rest/users/users#get-a-user",
            status: "404",
          },
          404,
          rateHeaders,
        ),
        rateLimit: rateMeta,
      };
    }
    return {
      service: "discovery",
      response: jsonResponse(
        {
          id: found.id,
          node_id: `MDQ6VXNlcj${found.id}`,
          login: found.login,
          name: found.name,
          company: found.company,
          blog: found.blog,
          location: found.location,
          email: found.email,
          bio: found.bio,
          hireable: found.hireable,
          followers: found.followers,
          public_repos: found.public_repos,
          html_url: found.html_url,
          url: `https://api.github.com/users/${found.login}`,
          avatar_url: `https://avatars.githubusercontent.com/u/${found.id}?v=4`,
          type: "User",
        },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/arxiv") {
    const q = url.searchParams.get("search_query") ?? "cs.AI";
    const arxivMax = Math.max(
      1,
      Math.min(50, Number(url.searchParams.get("max_results") ?? url.searchParams.get("limit") ?? limit) || limit),
    );
    const startIdx = Math.max(0, Math.floor(Number(url.searchParams.get("start") ?? "0") || 0));
    const count = Math.min(arxivMax, 10);
    const feedUpdated = new Date(nowMs).toISOString();
    const entries = Array.from({ length: count }, (_, idx) => {
      const i = startIdx + idx;
      const entryIso = new Date(nowMs - (i + 1) * 86_400_000).toISOString();
      const entryUrl = `http://arxiv.org/abs/2611.${String(i + 1).padStart(5, "0")}`;
      const pdfUrl = `https://arxiv.org/pdf/2611.${String(i + 1).padStart(5, "0")}v1`;
      return `<entry><id>${entryUrl}</id><updated>${entryIso}</updated><published>${entryIso}</published><title>${escapeXml(`Local Graph Coordination ${i + 1} (${q})`)}</title><author><name>Dr. Maya Patel ${i + 1}</name></author><summary>Research paper summary for ${escapeXml(q)}.</summary><link href="${entryUrl}" rel="alternate" type="text/html"/><link title="pdf" href="${pdfUrl}" rel="related" type="application/pdf"/><arxiv:primary_category xmlns:arxiv="http://arxiv.org/schemas/atom" term="cs.AI" scheme="http://arxiv.org/schemas/atom"/><category term="cs.AI" scheme="http://arxiv.org/schemas/atom"/></entry>`;
    }).join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom"><id>http://arxiv.org/api/query</id><title>ArXiv Query: ${escapeXml(q)}</title><updated>${feedUpdated}</updated><opensearch:totalResults>${count}</opensearch:totalResults><opensearch:startIndex>${startIdx}</opensearch:startIndex><opensearch:itemsPerPage>${arxivMax}</opensearch:itemsPerPage>${entries}</feed>`;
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
    const subLower = sub.toLowerCase();
    const statefulPosts = [...ctx.state.socialPosts.values()]
      .filter((p) => p.platform === "reddit" && (!p.channelOrSubreddit || p.channelOrSubreddit.toLowerCase() === subLower))
      .map((p) => ({
        kind: "t3",
        data: {
          id: p.id,
          subreddit: sub,
          title: p.text.slice(0, 120),
          selftext: p.text,
          author: p.authorHandle,
          created_utc: Math.floor(p.createdAtMs / 1000),
          permalink: `/r/${sub}/comments/${p.id}/post/`,
        },
      }));
    const intentDefaults = [
      {
        title: `Just moved here — looking for weekend coffee & running friends in r/${sub}`,
        selftext: "Just moved to the neighborhood and looking for a small dinner group or run club.",
        author: "newcomer_local_1",
      },
      {
        title: `Hiring a founding React/TypeScript engineer locally (r/${sub})`,
        selftext: "Looking for a senior React engineer or technical cofounder to meet for coffee this week.",
        author: "startup_founder_2",
      },
      {
        title: `Looking for freelance portrait photographer / weekend gig work in r/${sub}`,
        selftext: "Available for freelance photography and local weekend gigs.",
        author: "local_creator_3",
      },
      {
        title: `Looking for a reliable roommate & cool local events in r/${sub}`,
        selftext: "Seeking a quiet roommate and recommendations for small local events.",
        author: "neighbor_seeker_4",
      },
    ].map((item, i) => ({
      kind: "t3",
      data: {
        id: `disc_rd_${ctx.state.seed}_${i + 1}`,
        subreddit: sub,
        title: item.title,
        selftext: item.selftext,
        author: item.author,
        created_utc: Math.floor((nowMs - (i + 1) * 7_200_000) / 1000),
        permalink: `/r/${sub}/comments/disc_rd_${ctx.state.seed}_${i + 1}/post/`,
      },
    }));
    const children = [...statefulPosts, ...intentDefaults].slice(0, limit);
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
    return { service: "public_events", response: jsonResponse(rows, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (
    path === "/discovery/nyc-parks" ||
    path === "/discovery/nyc_parks" ||
    path === "/public-events/nyc-parks.json" ||
    path === "/public-events/resource/w3wp-dpdi.json"
  ) {
    const parks = buildSocrataParkRows(ctx, "nyc", limit, nowMs);
    return {
      service: path.startsWith("/public-events/") ? "public_events" : "discovery",
      response: jsonResponse(parks, 200, rateHeaders),
      rateLimit: rateMeta,
    };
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
        headers: { "content-type": "text/xml; charset=utf-8", ...rateHeaders },
      }),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/partiful" || path.startsWith("/discovery/partiful/")) {
    const slug = path.replace(/^\/discovery\/partiful\/?/, "") || "demo-event";
    const l2 = getLayer2State(ctx.state);
    const matched =
      l2.events.get(slug) ??
      [...l2.events.values()].find((e) => e.site === "partiful" && (e.url.endsWith(`/${slug}`) || e.city === slug)) ??
      [...l2.events.values()].find((e) => e.site === "partiful");
    const jsonLd = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Event",
      name: matched?.title ?? `Neighborhood Coffee & Walk (${slug})`,
      startDate: new Date(matched?.startsAtMs ?? nowMs + 2 * 86_400_000).toISOString(),
      location: { "@type": "Place", name: matched?.venueName ?? "West Village Public Cafe" },
      organizer: { "@type": "Person", name: "Maya Host" },
      description: matched?.description ?? "Small 18+ local coffee meetup in West Village.",
    });
    const html = `<!doctype html><html><head><title>${matched?.title ?? "Partiful Event"}</title><script type="application/ld+json">${jsonLd}</script></head><body></body></html>`;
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
    const q = url.searchParams.get("search") ?? "jordan";
    const oaPerPage = Math.max(
      1,
      Math.min(
        50,
        Number(url.searchParams.get("per-page") ?? url.searchParams.get("per_page") ?? url.searchParams.get("limit") ?? limit) ||
          limit,
      ),
    );
    const hasKey = Boolean(url.searchParams.get("api_key") || req.headers.get("authorization"));
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const updatedIso = new Date(nowMs).toISOString();
    const results = Array.from({ length: Math.min(oaPerPage, 10) }, (_, i) => {
      const inst = {
        id: `https://openalex.org/I${100 + i}`,
        ror: `https://ror.org/00000000${i + 1}`,
        display_name: i === 0 ? "New York University" : "Columbia University",
        country_code: "US",
        type: "education",
        lineage: [`https://openalex.org/I${100 + i}`],
      };
      const orcid = `https://orcid.org/0000-0002-1825-000${i + 1}`;
      const id = `https://openalex.org/A${5000 + i}`;
      const displayName = `Prof. Jordan Kim ${i + 1}`;
      return {
        id,
        orcid,
        display_name: displayName,
        full_name: displayName,
        display_name_alternatives: [displayName],
        raw_author_names: [displayName],
        observed_orcids: [orcid],
        block_key: `jordan_kim_${i + 1}`,
        is_claimed: false,
        relevance_score: 100 - i * 10,
        works_count: 42 + i * 10,
        cited_by_count: 1800 + i * 400,
        awards_count: 1,
        summary_stats: {
          "2yr_mean_citedness": 3.5,
          h_index: 18 + i,
          i10_index: 25 + i,
        },
        ids: {
          openalex: id,
          orcid,
          observed_orcids: [orcid],
        },
        affiliations: [{ institution: inst, years: [2025, 2026] }],
        last_known_institutions: [inst],
        topics: [
          {
            id: "https://openalex.org/T10001",
            display_name: "Human-Computer Interaction",
            count: 12,
            subfield: { id: "https://openalex.org/subfields/1709", display_name: "Human-Computer Interaction" },
            field: { id: "https://openalex.org/fields/17", display_name: "Computer Science" },
            domain: { id: "https://openalex.org/domains/3", display_name: "Physical Sciences" },
          },
        ],
        topic_share: [
          {
            id: "https://openalex.org/T10001",
            display_name: "Human-Computer Interaction",
            value: 0.25,
            subfield: { id: "https://openalex.org/subfields/1709", display_name: "Human-Computer Interaction" },
            field: { id: "https://openalex.org/fields/17", display_name: "Computer Science" },
            domain: { id: "https://openalex.org/domains/3", display_name: "Physical Sciences" },
          },
        ],
        x_concepts: [
          {
            id: "https://openalex.org/C41008148",
            wikidata: "https://www.wikidata.org/wiki/Q21198",
            display_name: "Computer science",
            score: 85.4,
          },
        ],
        counts_by_year: [{ year: 2026, works_count: 5, oa_works_count: 4, cited_by_count: 120 }],
        works_api_url: `https://api.openalex.org/works?filter=author.id:A${5000 + i}`,
        awards_api_url: `https://api.openalex.org/awards?filter=author.id:A${5000 + i}`,
        created_date: today,
        updated_date: updatedIso,
      };
    });
    return {
      service: "discovery",
      response: jsonResponse(
        {
          meta: {
            count: results.length,
            db_response_time_ms: 8,
            page: 1,
            per_page: oaPerPage,
            groups_count: null,
            cost_usd: 0.001,
            notice: hasKey ? "OpenAlex API" : "OpenAlex API (anonymous pool)",
            x_query: {
              oql: `get authors where text has ${q}`,
              x_new_oql: `get authors where text has ${q}`,
              oqo: {
                get_rows: "authors",
                filter_rows: [{ column_id: "text.search", value: q, operator: "has" }],
              },
              url: `/authors?filter=text.search%3A${encodeURIComponent(q)}&per_page=${oaPerPage}`,
              order: "best matches first",
              order_default: true,
            },
          },
          results,
          group_by: [],
        },
        200,
        {
          ...rateHeaders,
          "x-ratelimit-cost-usd": "0.001",
          "x-ratelimit-limit-usd": hasKey ? "1.0" : "0.1",
          "x-ratelimit-remaining-usd": hasKey ? "0.999" : "0.099",
        },
      ),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/sec") {
    const rawUa = req.headers.get("user-agent");
    if (rawUa !== null) {
      const trimmedUa = rawUa.trim();
      const lowerUa = trimmedUa.toLowerCase();
      const isDefaultRuntimeUa = lowerUa === "node" || lowerUa === "undici";
      if (!isDefaultRuntimeUa && (!trimmedUa || !trimmedUa.includes("@"))) {
        return {
          service: "discovery",
          response: jsonResponse(
            {
              error: "sec_fair_access_user_agent_required",
              message: "SEC EDGAR requires a User-Agent header with application name and contact email (e.g. AppName contact@domain.com).",
            },
            403,
            rateHeaders,
          ),
          rateLimit: rateMeta,
        };
      }
    }
    const q = url.searchParams.get("q") ?? "robotics";
    const secSize = Math.max(
      1,
      Math.min(50, Number(url.searchParams.get("size") ?? url.searchParams.get("limit") ?? limit) || limit),
    );
    const secFrom = Math.max(0, Math.floor(Number(url.searchParams.get("from") ?? "0") || 0));
    const fileDate = new Date(nowMs - 86_400_000).toISOString().slice(0, 10);
    const hitCount = Math.min(secSize, 10);
    const hits = Array.from({ length: hitCount }, (_, idx) => {
      const i = secFrom + idx;
      const cik = `00019000${String(i + 1).padStart(2, "0")}`;
      return {
        _index: "edgar_file",
        _id: `formd_${ctx.state.seed}_${i + 1}`,
        _score: Math.max(1, 10 - idx),
        _source: {
          ciks: [cik],
          display_names: [`Acme Labs ${i + 1} Inc.  (CIK ${cik})`],
          biz_locations: ["New York, NY"],
          biz_states: ["NY"],
          inc_states: ["DE"],
          form: "D",
          root_forms: ["D"],
          file_type: "D",
          file_num: [`021-50000${i + 1}`],
          film_num: [`2610000${i + 1}`],
          adsh: `${cik}-26-00000${i + 1}`,
          items: [],
          sics: ["7372"],
          sequence: i + 1,
          file_date: fileDate,
          period_ending: fileDate,
          xsl: null,
          file_description: "Form D Notice of Exempt Offering of Securities",
        },
      };
    });
    return {
      service: "discovery",
      response: jsonResponse(
        {
          took: 4,
          timed_out: false,
          _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
          hits: {
            total: { value: hits.length, relation: "eq" },
            max_score: hits[0]?._score ?? 0,
            hits,
          },
          aggregations: {
            form_filter: { doc_count_error_upper_bound: 0, sum_other_doc_count: 0, buckets: [] },
            entity_filter: { doc_count_error_upper_bound: 0, sum_other_doc_count: 0, buckets: [] },
            sic_filter: { doc_count_error_upper_bound: 0, sum_other_doc_count: 0, buckets: [] },
            biz_states_filter: { doc_count_error_upper_bound: 0, sum_other_doc_count: 0, buckets: [] },
          },
          query: {
            query: {
              bool: {
                must: [{ match_phrase: { doc_text: q } }],
                filter: [],
                should: [],
                must_not: [],
              },
            },
            from: secFrom,
            size: secSize,
            _source: { exclude: [] },
            aggregations: {
              form_filter: { terms: { field: "root_forms", size: 10 } },
              entity_filter: { terms: { field: "display_names.raw", size: 10 } },
              sic_filter: { terms: { field: "sics", size: 10 } },
              biz_states_filter: { terms: { field: "biz_states", size: 10 } },
            },
          },
        },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/propublica") {
    const q = url.searchParams.get("q") ?? "community";
    const stateFilter = (url.searchParams.get("state[id]") ?? "NY").trim().toUpperCase() || "NY";
    const curPage = Math.max(0, Math.floor(Number(url.searchParams.get("page") ?? "0") || 0));
    const cityByState: Record<string, string> = {
      NY: "New York",
      CA: "San Francisco",
      IL: "Chicago",
      FL: "Miami",
      TX: "Austin",
    };
    const orgCity = cityByState[stateFilter] ?? "New York";
    const organizations = Array.from({ length: Math.min(limit, 5) }, (_, i) => {
      const ein = 120000000 + curPage * 25 + i;
      const einStr = String(ein);
      return {
        ein,
        strein: `${einStr.slice(0, 2)}-${einStr.slice(2)}`,
        name: `Local Arts & Community Foundation ${curPage * 25 + i + 1}`,
        sub_name: `Local Arts & Community Foundation ${curPage * 25 + i + 1}`,
        city: orgCity,
        state: stateFilter,
        ntee_code: "A20",
        raw_ntee_code: "A20",
        subseccd: 3,
        has_subseccd: true,
        have_filings: true,
        have_extracts: true,
        have_pdfs: true,
        score: 10 - i,
      };
    });
    return {
      service: "discovery",
      response: jsonResponse(
        {
          total_results: organizations.length,
          organizations,
          num_pages: 1,
          cur_page: curPage,
          page_offset: curPage * 25,
          per_page: 25,
          search_query: q,
          data_source: "ProPublica Nonprofit Explorer API",
          api_version: 2,
        },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/clinicaltrials") {
    const ctPageSize = Math.max(
      1,
      Math.min(50, Number(url.searchParams.get("pageSize") ?? url.searchParams.get("limit") ?? limit) || limit),
    );
    const locn = (url.searchParams.get("query.locn") ?? "").trim();
    const ctCity = locn || "New York";
    const today = new Date(nowMs).toISOString().slice(0, 10);
    // The twin holds a fixed set of 10 studies. The page token carries the
    // offset of the next page, so a client that follows it advances through
    // the set and stops when no token comes back, as on ClinicalTrials.gov.
    const ctTotal = 10;
    const ctToken = url.searchParams.get("pageToken");
    const ctTokenMatch = ctToken === null ? null : /^next_page_token_(\d+)$/.exec(ctToken);
    if (ctToken !== null && !ctTokenMatch) {
      return {
        service: "discovery",
        response: jsonResponse({ error: "invalid_page_token" }, 400, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    const ctOffset = ctTokenMatch ? Number(ctTokenMatch[1]) : 0;
    const ctCount = Math.max(0, Math.min(ctPageSize, ctTotal - ctOffset));
    const studies = Array.from({ length: ctCount }, (_, idx) => idx + ctOffset).map((i) => ({
      protocolSection: {
        identificationModule: {
          nctId: `NCT090000${String(i + 1).padStart(2, "0")}`,
          orgStudyIdInfo: { id: `NYC-2026-00${i + 1}` },
          organization: { fullName: `${ctCity} Medical Center`, class: "OTHER" },
          briefTitle: `Longevity Study ${i + 1}`,
          officialTitle: `A Clinical Study of Healthy Longevity and Sleep ${i + 1}`,
        },
        statusModule: {
          statusVerifiedDate: today.slice(0, 7),
          overallStatus: "RECRUITING",
          expandedAccessInfo: { hasExpandedAccess: false },
          startDateStruct: { date: today, type: "ACTUAL" },
          primaryCompletionDateStruct: { date: "2028-01-01", type: "ESTIMATED" },
          completionDateStruct: { date: "2028-06-01", type: "ESTIMATED" },
          studyFirstSubmitDate: today,
          studyFirstSubmitQcDate: today,
          studyFirstPostDateStruct: { date: today, type: "ACTUAL" },
          lastUpdateSubmitDate: today,
          lastUpdatePostDateStruct: { date: today, type: "ACTUAL" },
        },
        sponsorCollaboratorsModule: {
          responsibleParty: {
            type: "PRINCIPAL_INVESTIGATOR",
            investigatorFullName: `Dr. Elena Vance ${i + 1}`,
            investigatorTitle: "Professor of Sleep Medicine",
            investigatorAffiliation: `${ctCity} Medical Center`,
          },
          leadSponsor: { name: `${ctCity} Medical Center`, class: "OTHER" },
          collaborators: [{ name: `${ctCity} Research Institute`, class: "OTHER" }],
        },
        oversightModule: {
          oversightHasDmc: true,
          isFdaRegulatedDrug: false,
          isFdaRegulatedDevice: false,
        },
        descriptionModule: {
          briefSummary: "Observational and behavioral sleep and circadian rhythm study.",
          detailedDescription: "Evaluates sleep regularity and wellness metrics across participants.",
        },
        conditionsModule: {
          conditions: ["Sleep Quality"],
          keywords: ["Sleep", "Wellness"],
        },
        designModule: {
          studyType: "INTERVENTIONAL",
          phases: ["NA"],
          designInfo: {
            allocation: "RANDOMIZED",
            interventionModel: "PARALLEL",
            primaryPurpose: "PREVENTION",
            maskingInfo: { masking: "NONE", whoMasked: [] },
          },
          enrollmentInfo: { count: 120, type: "ESTIMATED" },
          patientRegistry: false,
        },
        armsInterventionsModule: {
          armGroups: [{ label: "Intervention", type: "EXPERIMENTAL", interventionNames: ["Behavioral: Sleep Hygiene"] }],
          interventions: [{ type: "BEHAVIORAL", name: "Sleep Hygiene", description: "Structured sleep coaching.", armGroupLabels: ["Intervention"] }],
        },
        outcomesModule: {
          primaryOutcomes: [{ measure: "Sleep Efficiency", description: "Actigraphy sleep score", timeFrame: "8 weeks" }],
          secondaryOutcomes: [{ measure: "Mood Score", description: "Self-report survey", timeFrame: "8 weeks" }],
          otherOutcomes: [],
        },
        eligibilityModule: {
          eligibilityCriteria: "Inclusion Criteria: Adults 18+.",
          healthyVolunteers: true,
          sex: "ALL",
          minimumAge: "18 Years",
          maximumAge: "65 Years",
          stdAges: ["ADULT"],
          samplingMethod: "NON_PROBABILITY_SAMPLE",
          studyPopulation: `${ctCity} community volunteers`,
        },
        contactsLocationsModule: {
          overallOfficials: [{ name: `Dr. Elena Vance ${i + 1}`, affiliation: `${ctCity} Medical Center`, role: "PRINCIPAL_INVESTIGATOR" }],
          locations: [
            {
              facility: `${ctCity} Medical Center`,
              status: "RECRUITING",
              city: ctCity,
              state: "New York",
              zip: "10016",
              country: "United States",
              contacts: [{ name: "Study Coordinator", role: "CONTACT" }],
              geoPoint: { lat: 40.7421, lon: -73.974 },
            },
          ],
        },
      },
      derivedSection: {
        miscInfoModule: { versionHolder: today },
        conditionBrowseModule: { meshes: [{ id: "D012890", term: "Sleep" }], ancestors: [{ id: "D000001", term: "Sleep Disorders" }] },
        interventionBrowseModule: { meshes: [{ id: "D001521", term: "Behavior Therapy" }], ancestors: [{ id: "D000002", term: "Therapeutics" }] },
      },
      hasResults: false,
    }));
    return {
      service: "discovery",
      response: jsonResponse(
        {
          studies,
          ...(ctOffset + studies.length < ctTotal
            ? { nextPageToken: `next_page_token_${ctOffset + studies.length}` }
            : {}),
        },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
  }

  const evtMatch = /^\/discovery\/(luma|eventbrite)(?:\/(.*))?$/.exec(path);
  if (evtMatch) {
    const source = evtMatch[1] as "luma" | "eventbrite";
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
    const l2 = getLayer2State(ctx.state);
    const stored = [...l2.events.values()]
      .filter((e) => e.site === source && e.city === city)
      .slice(0, limit)
      .map((e) => ({
        id: e.id,
        name: e.title,
        start_at: new Date(e.startsAtMs).toISOString(),
        url: e.url,
        guests_count: e.guests.length,
      }));
    const events =
      stored.length > 0
        ? stored
        : [
            { id: `${source}_${city}_1`, name: `${city.toUpperCase()} Founders & Creators Salon`, start_at: new Date(nowMs + 2 * 86_400_000).toISOString() },
            { id: `${source}_${city}_2`, name: `${city.toUpperCase()} Sunday Coffee Run`, start_at: new Date(nowMs + 3 * 86_400_000).toISOString() },
          ];
    return {
      service: "discovery",
      response: jsonResponse({ source, city, events }, 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  return { service: "discovery", response: jsonResponse({ error: `Unhandled discovery route ${path}` }, 404, rateHeaders), rateLimit: rateMeta };
}
