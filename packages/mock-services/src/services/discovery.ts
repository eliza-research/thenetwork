import { escapeXml, jsonResponse, parseJsonBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import { eventToJsonLd, findPartifulEvent } from "../web/events.ts";
import { htmlResponse, renderPage } from "../web/layout.ts";

function matchesHnNumericFilters(item: { createdAtMs: number; points: number }, rawFilters: string): boolean {
  if (!rawFilters.trim()) return true;
  const clauses = rawFilters.split(",").map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    const m = /^(created_at_i|points)\s*(>=|<=|>|<|=)\s*(\d+(?:\.\d+)?)$/.exec(clause);
    if (!m) continue;
    const field = m[1]!;
    const op = m[2]!;
    const target = Number(m[3]!);
    const val = field === "created_at_i" ? Math.floor(item.createdAtMs / 1000) : item.points;
    if (op === ">" && !(val > target)) return false;
    if (op === ">=" && !(val >= target)) return false;
    if (op === "<" && !(val < target)) return false;
    if (op === "<=" && !(val <= target)) return false;
    if (op === "=" && !(val === target)) return false;
  }
  return true;
}

const DISCOVERY_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

interface PaginationWindow {
  readonly offset: number;
  readonly limit: number;
  readonly page: number;
}

function parsePaginationWindow(
  url: URL,
  opts: {
    readonly defaultLimit: number;
    readonly maxLimit?: number;
    readonly zeroIndexedPage?: boolean;
    readonly limitParams?: readonly string[];
    readonly offsetParams?: readonly string[];
    readonly pageParams?: readonly string[];
  },
): PaginationWindow {
  const maxLimit = opts.maxLimit ?? 50;
  let rawLimit: string | null = null;
  for (const key of opts.limitParams ?? ["per_page", "per-page", "limit", "$limit"]) {
    const val = url.searchParams.get(key);
    if (val !== null && val.trim() !== "") {
      rawLimit = val;
      break;
    }
  }
  const parsedLimit = rawLimit !== null ? Number(rawLimit) : opts.defaultLimit;
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.max(1, Math.min(maxLimit, Math.floor(parsedLimit)))
    : opts.defaultLimit;

  for (const key of opts.offsetParams ?? ["offset", "start", "from"]) {
    const val = url.searchParams.get(key);
    if (val !== null && val.trim() !== "") {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed >= 0) {
        const offset = Math.floor(parsed);
        const pageIndex = Math.floor(offset / limit);
        return { offset, limit, page: opts.zeroIndexedPage ? pageIndex : pageIndex + 1 };
      }
    }
  }

  let rawPage: string | null = null;
  for (const key of opts.pageParams ?? ["page"]) {
    const val = url.searchParams.get(key);
    if (val !== null && val.trim() !== "") {
      rawPage = val;
      break;
    }
  }
  if (rawPage !== null) {
    const parsedPage = Number(rawPage);
    if (Number.isFinite(parsedPage)) {
      const pageIdx = opts.zeroIndexedPage
        ? Math.max(0, Math.floor(parsedPage))
        : Math.max(0, Math.floor(parsedPage) - 1);
      return {
        offset: pageIdx * limit,
        limit,
        page: opts.zeroIndexedPage ? pageIdx : pageIdx + 1,
      };
    }
  }

  return { offset: 0, limit, page: opts.zeroIndexedPage ? 0 : 1 };
}

function inferDiscoveryCity(haystack: string): string | null {
  const lower = haystack.toLowerCase();
  if (/\b(?:nyc|new\s+york|manhattan|brooklyn|williamsburg|soho|west\s+village|nyu|columbia|cornell\s+tech|i57206974|i78577930|i4405261073)\b|ucnyc/.test(lower)) return "nyc";
  if (/\b(?:sf|san\s+francisco|bay\s+area|mission\s+district|hayes\s+valley|ucsf|stanford|berkeley|i180670191|i97018004)\b|ucsf/.test(lower)) return "sf";
  if (/\b(?:la|los\s+angeles|silver\s+lake|venice|santa\s+monica|ucla|caltech|usc|i161318765|i1174212|i122411786)\b|ucla/.test(lower)) return "la";
  if (/\b(?:chicago|west\s+loop|logan\s+square|river\s+north|uchicago|northwestern|i40347166|i111979921)\b|ucchicago/.test(lower)) return "chicago";
  if (/\b(?:miami|wynwood|brickell|coral\s+gables|umiami|i145608581)\b|ucmiami/.test(lower)) return "miami";
  if (/\b(?:austin|east\s+austin|south\s+congress|zilker|ut\s+austin|i86519309)\b|ucaustin/.test(lower)) return "austin";
  if (/\b(?:london|shoreditch|soho\s+london)\b|uclondon/.test(lower)) return "london";
  if (/\b(?:boston|cambridge)\b|ucboston/.test(lower)) return "boston";
  if (/\b(?:seattle|capitol\s+hill\s+seattle)\b|ucseattle/.test(lower)) return "seattle";
  return null;
}

function inferCityFromStateCode(stateCode: string | null): string | null {
  const code = (stateCode ?? "").trim().toUpperCase();
  if (code === "NY") return "nyc";
  if (code === "IL") return "chicago";
  if (code === "FL") return "miami";
  if (code === "TX") return "austin";
  if (code === "MA") return "boston";
  if (code === "WA") return "seattle";
  return null;
}

interface DiscoveryCityMeta {
  readonly code: string;
  readonly label: string;
  readonly state: string;
  readonly stateFullName: string;
  readonly zip: string;
  readonly lat: number;
  readonly lon: number;
  readonly locationLabel: string;
  readonly neighborhoods: readonly [string, string, string];
  readonly medicalCenter: string;
  readonly institutions: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

const DISCOVERY_CITIES: readonly DiscoveryCityMeta[] = [
  {
    code: "nyc",
    label: "New York",
    state: "NY",
    stateFullName: "New York",
    zip: "10016",
    lat: 40.7421,
    lon: -73.974,
    locationLabel: "New York, NY",
    neighborhoods: ["West Village", "Williamsburg", "SoHo"],
    medicalCenter: "NYU Langone & Mount Sinai Health",
    institutions: [
      { id: "I57206974", name: "New York University" },
      { id: "I78577930", name: "Columbia University" },
      { id: "I4405261073", name: "Cornell Tech" },
    ],
  },
  {
    code: "sf",
    label: "San Francisco",
    state: "CA",
    stateFullName: "California",
    zip: "94110",
    lat: 37.7631,
    lon: -122.4586,
    locationLabel: "San Francisco, CA",
    neighborhoods: ["Mission", "Hayes Valley", "North Beach"],
    medicalCenter: "UCSF Medical Center & Stanford Health",
    institutions: [
      { id: "I180670191", name: "University of California, San Francisco" },
      { id: "I97018004", name: "Stanford University" },
    ],
  },
  {
    code: "la",
    label: "Los Angeles",
    state: "CA",
    stateFullName: "California",
    zip: "90095",
    lat: 34.0662,
    lon: -118.4452,
    locationLabel: "Los Angeles, CA",
    neighborhoods: ["Silver Lake", "Venice", "Echo Park"],
    medicalCenter: "UCLA Health & Cedars-Sinai Medical Center",
    institutions: [
      { id: "I161318765", name: "University of California, Los Angeles" },
      { id: "I1174212", name: "University of Southern California" },
      { id: "I122411786", name: "California Institute of Technology" },
    ],
  },
  {
    code: "chicago",
    label: "Chicago",
    state: "IL",
    stateFullName: "Illinois",
    zip: "60611",
    lat: 41.8947,
    lon: -87.6213,
    locationLabel: "Chicago, IL",
    neighborhoods: ["West Loop", "Logan Square", "River North"],
    medicalCenter: "Northwestern Memorial & UChicago Medicine",
    institutions: [
      { id: "I40347166", name: "University of Chicago" },
      { id: "I111979921", name: "Northwestern University" },
    ],
  },
  {
    code: "miami",
    label: "Miami",
    state: "FL",
    stateFullName: "Florida",
    zip: "33136",
    lat: 25.7905,
    lon: -80.2102,
    locationLabel: "Miami, FL",
    neighborhoods: ["Wynwood", "Brickell", "Coconut Grove"],
    medicalCenter: "University of Miami Health System",
    institutions: [
      { id: "I145608581", name: "University of Miami" },
    ],
  },
  {
    code: "austin",
    label: "Austin",
    state: "TX",
    stateFullName: "Texas",
    zip: "78712",
    lat: 30.2747,
    lon: -97.7341,
    locationLabel: "Austin, TX",
    neighborhoods: ["East Austin", "South Congress", "Zilker"],
    medicalCenter: "Dell Medical School at UT Austin",
    institutions: [
      { id: "I86519309", name: "The University of Texas at Austin" },
    ],
  },
];

const DISCOVERY_CITY_BY_CODE = new Map(DISCOVERY_CITIES.map((c) => [c.code, c]));

const RESEARCHER_FIRST_NAMES = ["Maya", "Jordan", "Elena", "David", "Priya", "Marcus", "Hannah", "Omar", "Clara", "Kenji"] as const;
const RESEARCHER_LAST_NAMES = ["Patel", "Kim", "Vance", "Okafor", "Chen", "Reyes", "Kowalski", "Sato", "Lindholm", "Alvarez"] as const;
const GITHUB_ROLES: ReadonlyArray<{ readonly handleTag: string; readonly skills: readonly string[]; readonly bio: string }> = [
  { handleTag: "systems", skills: ["rust", "typescript", "postgres"], bio: "Distributed systems & local-first Postgres engineer." },
  { handleTag: "ai", skills: ["python", "pytorch", "agents"], bio: "Multi-agent evaluation & graph matching researcher." },
  { handleTag: "fullstack", skills: ["typescript", "react", "node"], bio: "Founding product engineer building real-time social apps." },
  { handleTag: "infra", skills: ["go", "kubernetes", "cloudflare"], bio: "Edge networking, observability, and security engineer." },
  { handleTag: "design", skills: ["typescript", "css", "webgl"], bio: "Design engineer focused on typography and interactive tools." },
  { handleTag: "ml", skills: ["python", "jax", "retrieval"], bio: "Applied ML lead working on ranking and cold-start retrieval." },
];
const ARXIV_TOPICS: ReadonlyArray<{
  readonly category: string;
  readonly topic: string;
  readonly keywords: readonly string[];
  readonly summary: string;
}> = [
  {
    category: "cs.AI",
    topic: "Consent-First Autonomous Agent Coordination",
    keywords: ["autonomous", "agents", "coordination", "cs.ai", "llm"],
    summary: "Evaluates double-opt-in autonomous agents orchestrating small-group real-world introductions under strict privacy constraints.",
  },
  {
    category: "cs.SI",
    topic: "Bipartite Social Matching Under Cold-Start Sparsity",
    keywords: ["social", "matching", "graph", "cold-start", "cs.si"],
    summary: "Analyzes Sinkhorn optimal transport and external-bridge fallback decay from N=1 to N=100 across dense urban neighborhoods.",
  },
  {
    category: "cs.MA",
    topic: "Multi-Agent Negotiation for Scheduling & Venue Selection",
    keywords: ["multi-agent", "agents", "scheduling", "negotiation", "cs.ma"],
    summary: "Formalizes multi-turn preference elicitation and real-time backup venue pivoting without disclosing private calendars.",
  },
  {
    category: "cs.CR",
    topic: "Fenced Prompt-Injection Defenses for Automated Review Judges",
    keywords: ["security", "safety", "prompt", "judge", "cs.cr"],
    summary: "Benchmarks multi-pass LLM safety review panels with cryptographic packet hashing and deterministic leak guards.",
  },
  {
    category: "cs.LG",
    topic: "Calibrated Small-Classifier Filtering for Private Message Relays",
    keywords: ["ml", "classifier", "relay", "safety", "cs.lg"],
    summary: "Studies low-latency text moderation classifiers balancing high scam/harassment recall with under-2% benign false-positive rates.",
  },
  {
    category: "cs.HC",
    topic: "Local Community Formation via Small-Table Introductions",
    keywords: ["social", "community", "human", "friends", "cs.hc"],
    summary: "Empirical study of neighborhood-scale group gatherings and day-30 retention in five metropolitan regions.",
  },
];
const STARTUP_PREFIXES = ["Meridian", "Harbor", "Canopy", "Foundry", "Loomwork", "Vesper"] as const;
const STARTUP_DOMAINS = ["Labs", "Robotics", "Bio", "Systems", "Compute", "Health"] as const;
const NONPROFIT_THEMES = [
  "Arts & Civic Salon Foundation",
  "Public Parks & Trails Conservancy",
  "Neighborhood Music & Makers Guild",
  "Community Science & Library Trust",
  "Urban Architecture & Design Forum",
  "Independent Film & Journalism Fund",
] as const;
const CLINICAL_THEMES = [
  "Digital Biomarkers & Social Longevity Trial",
  "Circadian Sleep Architecture & Recovery Study",
  "Cardiometabolic Prevention Community Cohort",
  "Neurocognitive Resilience & Stress Biomarkers",
  "Preventive Genomics & Lifestyle Intervention",
] as const;
const YOUTUBE_SERIES: ReadonlyArray<{
  readonly titleTpl: string;
  readonly descTpl: string;
  readonly baseViews: number;
}> = [
  { titleTpl: "{city} Street Interview: Dating & Making Friends in {hood}", descTpl: "Candid sidewalk street interview asking locals in {hood} how they meet people offline.", baseViews: 32000 },
  { titleTpl: "Ask {city}: Best Third Places & Coffee Spots in {hood}", descTpl: "Vox pop with neighborhood regulars comparing local cafes and supper clubs in {hood}.", baseViews: 26500 },
  { titleTpl: "Founders & Builders on the Street ({city} — {hood})", descTpl: "Short interviews with engineers, designers, and indie founders around {hood}.", baseViews: 41000 },
  { titleTpl: "{city} Night Out vs Coffee Walk: What Locals Prefer ({hood})", descTpl: "Street interview series exploring sober-friendly and small-group hangouts in {hood}.", baseViews: 29400 },
  { titleTpl: "New to {city}? How People Actually Build a Crew in {hood}", descTpl: "Stories from recent transplants settling into {hood} and finding weekend run clubs.", baseViews: 53000 },
  { titleTpl: "Sidetalk {city}: Honest Takes on Modern Dating Apps ({hood})", descTpl: "Unfiltered street reactions from {hood} singles tired of endless swiping.", baseViews: 68000 },
  { titleTpl: "{city} Local Creators & Book Clubs Tour ({hood})", descTpl: "Visiting small bookstore salons, listening bars, and maker workshops across {hood}.", baseViews: 22100 },
  { titleTpl: "Weekend Walk & Talk Across {city} ({hood} Edition)", descTpl: "Walking interviews with artists, founders, and runners throughout {hood}.", baseViews: 37800 },
];

interface EnrichedGithubUser {
  readonly id: number;
  readonly login: string;
  readonly name: string;
  readonly city: string;
  readonly company: string;
  readonly blog: string;
  readonly location: string;
  readonly email: string;
  readonly bio: string;
  readonly hireable: boolean;
  readonly followers: number;
  readonly public_repos: number;
  readonly html_url: string;
  readonly skills: readonly string[];
}

function buildEnrichedGithubRoster(seed: number): EnrichedGithubUser[] {
  const out: EnrichedGithubUser[] = [];
  let seq = 0;
  for (const city of DISCOVERY_CITIES) {
    for (let i = 0; i < GITHUB_ROLES.length; i += 1) {
      seq += 1;
      const role = GITHUB_ROLES[i]!;
      const first = RESEARCHER_FIRST_NAMES[(seq + seed) % RESEARCHER_FIRST_NAMES.length]!;
      const last = RESEARCHER_LAST_NAMES[(seq * 3 + seed) % RESEARCHER_LAST_NAMES.length]!;
      const hood = city.neighborhoods[i % city.neighborhoods.length]!;
      const login = `${city.code}_${role.handleTag}_${i + 1}`;
      out.push({
        id: 50_000 + seed * 100 + seq,
        login,
        name: `${first} ${last}`,
        city: city.code,
        company: `@${STARTUP_PREFIXES[i % STARTUP_PREFIXES.length]!.toLowerCase()}-${city.code}`,
        blog: `https://${login}.example`,
        location: `${hood}, ${city.locationLabel}`,
        email: `${login}@builders.example`,
        bio: `${role.bio} Based in ${hood}, ${city.label}.`,
        hireable: i % 3 !== 2,
        followers: 65 + ((seq * 47 + seed * 13) % 640),
        public_repos: 14 + ((seq * 7) % 48),
        html_url: `https://github.com/${login}`,
        skills: role.skills,
      });
    }
  }
  return out;
}

interface EnrichedHnHit {
  readonly objectID: string;
  readonly storyId: number;
  readonly storyTitle: string;
  readonly title: string;
  readonly author: string;
  readonly commentText: string;
  readonly url: string;
  readonly points: number;
  readonly createdAtMs: number;
  readonly city: string;
  readonly threadKind: "hiring" | "seeking" | "story";
}

function buildEnrichedHnEntries(seed: number, nowMs: number): EnrichedHnHit[] {
  const out: EnrichedHnHit[] = [];
  let seq = 0;
  for (const city of DISCOVERY_CITIES) {
    const storyTemplates: ReadonlyArray<{
      readonly kind: "hiring" | "seeking" | "story";
      readonly title: string;
      readonly text: string;
      readonly author: string;
    }> = [
      {
        kind: "story",
        title: `Show HN: Local-first AI agent graph for ${city.label} builders (${city.neighborhoods[0]})`,
        text: `Built an open-source multi-agent coordination tool in ${city.label} (${city.neighborhoods[0]}). Hosting a small 6-person builder coffee this week.`,
        author: `${city.code}_showhn_1`,
      },
      {
        kind: "story",
        title: `Ask HN: Anyone in ${city.label} (${city.neighborhoods[1]}) working on applied AI agents or distributed Postgres?`,
        text: `Just relocated to ${city.neighborhoods[1]}, ${city.locationLabel} and looking to meet engineers and technical founders in person.`,
        author: `${city.code}_askhn_2`,
      },
      {
        kind: "hiring",
        title: `Ask HN: Who is hiring? (${city.label})`,
        text: `${STARTUP_PREFIXES[0]} ${city.code.toUpperCase()} | Founding Staff TypeScript / Postgres Engineer | ${city.locationLabel} (${city.neighborhoods[0]}) | ONSITE / HYBRID | Building consent-first coordination infrastructure.`,
        author: `${city.code}_hiring_1`,
      },
      {
        kind: "hiring",
        title: `Ask HN: Who is hiring? (${city.label})`,
        text: `${STARTUP_PREFIXES[1]} Systems | Senior ML & Retrieval Engineer | ${city.locationLabel} (${city.neighborhoods[2]}) | Hybrid | Working on ranking, cold-start matching, and multi-agent evals.`,
        author: `${city.code}_hiring_2`,
      },
      {
        kind: "seeking",
        title: `Ask HN: Who wants to be hired? (${city.label})`,
        text: `Location: ${city.locationLabel} (${city.neighborhoods[1]}) | Technologies: TypeScript, Rust, Postgres, React | Seeking founding engineer or technical cofounder role locally.`,
        author: `${city.code}_seeker_1`,
      },
      {
        kind: "seeking",
        title: `Ask HN: Who wants to be hired? (${city.label})`,
        text: `Location: ${city.locationLabel} (${city.neighborhoods[2]}) | Technologies: Python, PyTorch, LLM evals | Open to staff ML roles or advisory sprints in ${city.label}.`,
        author: `${city.code}_seeker_2`,
      },
    ];
    for (const tpl of storyTemplates) {
      seq += 1;
      const oid = String(43_100_000 + seed * 1000 + seq);
      out.push({
        objectID: oid,
        storyId: 43_000_000 + seq,
        storyTitle: tpl.title,
        title: tpl.title,
        author: tpl.author,
        commentText: tpl.text,
        url: `https://news.ycombinator.com/item?id=${oid}`,
        points: 24 + ((seq * 19 + seed * 7) % 180),
        createdAtMs: nowMs - seq * 3_600_000,
        city: city.code,
        threadKind: tpl.kind,
      });
    }
  }
  return out;
}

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

export function buildCityOpenDataRows(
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
    const query = (url.searchParams.get("query") ?? "").trim();
    const tagsParam = (url.searchParams.get("tags") ?? "").trim().toLowerCase();
    const numericFilters = (url.searchParams.get("numericFilters") ?? "").trim();
    const paging = parsePaginationWindow(url, {
      defaultLimit: limit,
      zeroIndexedPage: true,
      limitParams: ["hitsPerPage", "per_page", "limit"],
      offsetParams: ["offset"],
      pageParams: ["page"],
    });
    const qLower = query.toLowerCase();
    const isByDate = path.includes("search_by_date");
    const l2 = getLayer2State(ctx.state);
    const wantsSeeking = qLower.includes("wants to be hired") || qLower.includes("seeking");
    const wantsHiring = qLower.includes("who is hiring") || qLower.includes("hiring");
    const wantsStoryOnly =
      tagsParam.length > 0 &&
      tagsParam.includes("story") &&
      !tagsParam.includes("comment") &&
      !/story_\d+/.test(tagsParam) &&
      !wantsHiring &&
      !wantsSeeking;
    const storyTagMatch = /story_(\d+)/.exec(tagsParam);
    const filterStoryId = storyTagMatch ? Number(storyTagMatch[1]) : null;
    const explicitCity = (url.searchParams.get("city") ?? "").trim().toLowerCase() || inferDiscoveryCity(query) || "";
    const tokens = qLower
      .replace(/who(?:'s| is)? hiring|who wants to be hired|\bor\b|\band\b/g, " ")
      .split(/[\s,"()]+/)
      .filter((t) => t.length >= 2);

    const seededComments: EnrichedHnHit[] = [...l2.hnComments.values()].map((c) => ({
      objectID: c.objectID,
      storyId: c.storyId,
      storyTitle: c.storyTitle,
      title: c.title,
      author: c.author,
      commentText: c.commentText,
      url: c.url,
      points: c.points,
      createdAtMs: c.createdAtMs,
      city: c.city,
      threadKind: c.threadKind,
    }));
    const enrichedEntries = buildEnrichedHnEntries(ctx.state.seed, nowMs);
    const seenIds = new Set(seededComments.map((c) => c.objectID));
    const combined: EnrichedHnHit[] = [
      ...seededComments,
      ...enrichedEntries.filter((e) => !seenIds.has(e.objectID)),
    ];

    const algoliaEnvelope = (
      hits: Array<Record<string, unknown>>,
      total: number,
    ) => ({
      hits,
      nbHits: total,
      page: paging.page,
      nbPages: Math.max(1, Math.ceil(total / paging.limit)),
      hitsPerPage: paging.limit,
      exhaustiveNbHits: true,
      exhaustiveTypo: true,
      exhaustive: { nbHits: true, typo: true },
      query,
      params: url.search.replace(/^\?/, ""),
      processingTimeMS: 1,
      serverTimeMS: 1,
      processingTimingsMS: { _request: { roundTrip: 1 }, fetch: { query: 1, scanning: 0, total: 1 }, total: 1 },
    });

    if (wantsStoryOnly) {
      const storiesById = new Map<
        number,
        { storyId: number; storyTitle: string; author: string; url: string; city: string; createdAtMs: number; points: number; count: number }
      >();
      for (const c of combined) {
        const prev = storiesById.get(c.storyId);
        if (!prev) {
          storiesById.set(c.storyId, {
            storyId: c.storyId,
            storyTitle: c.threadKind === "story" ? c.title : c.storyTitle,
            author: c.threadKind === "story" ? c.author : "whoishiring",
            url: c.threadKind === "story" ? c.url : `https://news.ycombinator.com/item?id=${c.storyId}`,
            city: c.city,
            createdAtMs: c.createdAtMs,
            points: c.threadKind === "story" ? c.points : Math.max(100, c.points * 10),
            count: 1,
          });
        } else {
          prev.count += 1;
          if (c.createdAtMs > prev.createdAtMs) prev.createdAtMs = c.createdAtMs;
        }
      }
      const numericFiltered = [...storiesById.values()].filter((s) => matchesHnNumericFilters(s, numericFilters));
      const cityScoped = explicitCity ? numericFiltered.filter((s) => s.city === explicitCity) : numericFiltered;
      const baseStories = cityScoped.length > 0 ? cityScoped : numericFiltered;
      const matchedStories = baseStories.filter((s) =>
        tokens.length === 0 ? true : tokens.some((tok) => `${s.city} ${s.storyTitle} ${s.author}`.toLowerCase().includes(tok)),
      );
      const stories = [...(matchedStories.length > 0 ? matchedStories : baseStories)].sort((a, b) =>
        isByDate ? b.createdAtMs - a.createdAtMs : b.points - a.points,
      );
      const slice = stories.slice(paging.offset, paging.offset + paging.limit);
      const hits = slice.map((s) => {
        const iso = new Date(s.createdAtMs).toISOString();
        return {
          objectID: String(s.storyId),
          story_id: s.storyId,
          title: s.storyTitle,
          author: s.author,
          url: s.url,
          points: s.points,
          num_comments: s.count,
          created_at_i: Math.floor(s.createdAtMs / 1000),
          created_at: iso,
          updated_at: iso,
          _tags: ["story", "ask_hn", `author_${s.author}`, `story_${s.storyId}`],
          _highlightResult: {
            title: { value: s.storyTitle, matchLevel: "full", matchedWords: [] },
            author: { value: s.author, matchLevel: "none", matchedWords: [] },
          },
        };
      });
      return {
        service: "discovery",
        response: jsonResponse(algoliaEnvelope(hits, stories.length), 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }

    const numericPool = combined.filter((c) => matchesHnNumericFilters(c, numericFilters));
    const byKind = filterStoryId !== null
      ? numericPool.filter((c) => c.storyId === filterStoryId)
      : wantsSeeking
        ? numericPool.filter((c) => c.threadKind === "seeking")
        : wantsHiring
          ? numericPool.filter((c) => c.threadKind === "hiring")
          : numericPool;
    const byCity = explicitCity ? byKind.filter((c) => c.city === explicitCity) : byKind;
    const basePool = byCity.length > 0 ? byCity : byKind;
    const matched = basePool.filter((c) => {
      if (tokens.length === 0) return true;
      const hay = `${c.city} ${c.title} ${c.commentText} ${c.storyTitle} ${c.author}`.toLowerCase();
      return tokens.some((t) => hay.includes(t));
    });
    const fullList = [...(matched.length > 0 ? matched : basePool)].sort((a, b) => {
      if (isByDate) return b.createdAtMs - a.createdAtMs;
      const aSeeded = seenIds.has(a.objectID) ? 1 : 0;
      const bSeeded = seenIds.has(b.objectID) ? 1 : 0;
      if (aSeeded !== bSeeded) return bSeeded - aSeeded;
      return b.points - a.points;
    });
    const chosen = fullList.slice(paging.offset, paging.offset + paging.limit);
    const hits = chosen.map((c) => {
      const iso = new Date(c.createdAtMs).toISOString();
      return {
        objectID: c.objectID,
        story_id: c.storyId,
        story_title: c.storyTitle,
        title: c.title,
        author: c.author,
        comment_text: c.commentText,
        url: c.url,
        points: c.points,
        num_comments: 1,
        children: [c.storyId],
        created_at_i: Math.floor(c.createdAtMs / 1000),
        created_at: iso,
        updated_at: iso,
        _tags: ["comment", `author_${c.author}`, `story_${c.storyId}`],
        _highlightResult: {
          author: { value: c.author, matchLevel: "none", matchedWords: [] },
          title: { value: c.title, matchLevel: "none", matchedWords: [], fullyHighlighted: false },
          story_text: { value: c.commentText, matchLevel: "none", matchedWords: [], fullyHighlighted: false },
          url: { value: c.url, matchLevel: "none", matchedWords: [] },
        },
      };
    });
    return {
      service: "discovery",
      response: jsonResponse(algoliaEnvelope(hits, fullList.length), 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  if (path === "/discovery/github" || path === "/discovery/github/search/users") {
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const paging = parsePaginationWindow(url, {
      defaultLimit: limit,
      maxLimit: 100,
      zeroIndexedPage: false,
      limitParams: ["per_page", "limit"],
      offsetParams: ["offset"],
      pageParams: ["page"],
    });
    const l2 = getLayer2State(ctx.state);
    const l2Users: EnrichedGithubUser[] = [...l2.githubUsers.values()].map((u) => ({
      id: u.id,
      login: u.login,
      name: u.name,
      city: u.city,
      company: u.company,
      blog: u.blog,
      location: u.location,
      email: u.email,
      bio: u.bio,
      hireable: u.hireable,
      followers: u.followers,
      public_repos: u.public_repos,
      html_url: u.html_url,
      skills: [...u.skills],
    }));
    const seenLogins = new Set(l2Users.map((u) => u.login));
    const allUsers: EnrichedGithubUser[] = [
      ...l2Users,
      ...buildEnrichedGithubRoster(ctx.state.seed).filter((u) => !seenLogins.has(u.login)),
    ];
    const explicitCityParam = (url.searchParams.get("city") ?? "").trim().toLowerCase();
    const followerBounds: Array<{ op: string; n: number }> = [];
    const cleaned = q
      .replace(/([a-z][a-z0-9_-]*):("[^"]*"|\S+)/g, (_token, key: string, value: string) => {
        if (key === "location" || key === "language") return ` ${value} `;
        if (key === "followers") {
          const bound = /^(>=|<=|>|<)?(\d+)$/.exec(value);
          const range = /^(\d+|\*)\.\.(\d+|\*)$/.exec(value);
          if (bound) followerBounds.push({ op: bound[1] ?? "=", n: Number(bound[2]) });
          else if (range) {
            if (range[1] !== "*") followerBounds.push({ op: ">=", n: Number(range[1]) });
            if (range[2] !== "*") followerBounds.push({ op: "<=", n: Number(range[2]) });
          }
        }
        return " ";
      })
      .split(/[\s,+"]+/)
      .filter((t) => t.length >= 2);
    const basePool = explicitCityParam ? allUsers.filter((u) => u.city === explicitCityParam) : allUsers;
    const matched = basePool.filter((u) => {
      const hay = `${u.city} ${u.location} ${u.bio} ${u.skills.join(" ")} ${u.login} ${u.name}`.toLowerCase();
      if (!cleaned.every((t) => hay.includes(t))) return false;
      return followerBounds.every(({ op, n }) =>
        op === ">" ? u.followers > n
        : op === ">=" ? u.followers >= n
        : op === "<" ? u.followers < n
        : op === "<=" ? u.followers <= n
        : u.followers === n,
      );
    });
    const chosen = matched.slice(paging.offset, paging.offset + paging.limit);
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
        { total_count: matched.length, incomplete_results: false, items },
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
      [...l2.githubUsers.values()].find((u) => u.login.toLowerCase() === loginLower) ??
      buildEnrichedGithubRoster(ctx.state.seed).find((u) => u.login.toLowerCase() === loginLower);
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
    const q = (url.searchParams.get("search_query") ?? url.searchParams.get("q") ?? "cs.AI").trim();
    const paging = parsePaginationWindow(url, {
      defaultLimit: Math.min(limit, 15),
      zeroIndexedPage: false,
      limitParams: ["max_results", "per_page", "limit"],
      offsetParams: ["start", "offset"],
      pageParams: ["page"],
    });
    const explicitCity = (url.searchParams.get("city") ?? "").trim().toLowerCase() || inferDiscoveryCity(q) || "";
    const tokens = q
      .toLowerCase()
      .replace(/\b(?:all|ti|au|abs|cat):/g, " ")
      .replace(/\b(?:or|and|andnot)\b/g, " ")
      .split(/[\s,+()"]+/)
      .filter((t) => t.length >= 2);

    const catalog: Array<{
      readonly idNum: string;
      readonly title: string;
      readonly author: string;
      readonly summary: string;
      readonly category: string;
      readonly city: string;
      readonly institution: string;
      readonly publishedMs: number;
      readonly keywords: readonly string[];
    }> = [];
    let seq = 0;
    for (const city of DISCOVERY_CITIES) {
      for (let i = 0; i < ARXIV_TOPICS.length; i += 1) {
        seq += 1;
        const t = ARXIV_TOPICS[i]!;
        const inst = city.institutions[i % city.institutions.length]!;
        const first = RESEARCHER_FIRST_NAMES[(seq + ctx.state.seed) % RESEARCHER_FIRST_NAMES.length]!;
        const last = RESEARCHER_LAST_NAMES[(seq * 2 + ctx.state.seed) % RESEARCHER_LAST_NAMES.length]!;
        catalog.push({
          idNum: `2611.${String(1000 + seq).padStart(5, "0")}`,
          title: `${t.topic}: ${city.label} Study #${seq}`,
          author: `Dr. ${first} ${last}`,
          summary: `${t.summary} Conducted with ${inst.name} (${city.locationLabel}). Query context: ${q}.`,
          category: t.category,
          city: city.code,
          institution: inst.name,
          publishedMs: nowMs - seq * 21_600_000,
          keywords: [...t.keywords, city.code, city.label.toLowerCase(), inst.name.toLowerCase()],
        });
      }
    }
    const cityScoped = explicitCity ? catalog.filter((p) => p.city === explicitCity) : catalog;
    const basePool = cityScoped.length > 0 ? cityScoped : catalog;
    const matched = basePool.filter((p) => {
      if (tokens.length === 0) return true;
      const hay = `${p.category} ${p.title} ${p.summary} ${p.author} ${p.institution} ${p.keywords.join(" ")}`.toLowerCase();
      return tokens.some((tok) => hay.includes(tok));
    });
    const fullList = matched.length > 0 ? matched : basePool;
    const slice = fullList.slice(paging.offset, paging.offset + paging.limit);
    const feedUpdated = new Date(nowMs).toISOString();
    const entries = slice.map((p) => {
      const entryIso = new Date(p.publishedMs).toISOString();
      const entryUrl = `http://arxiv.org/abs/${p.idNum}`;
      const pdfUrl = `https://arxiv.org/pdf/${p.idNum}v1`;
      const cat = escapeXml(p.category);
      return `<entry><id>${entryUrl}</id><updated>${entryIso}</updated><published>${entryIso}</published><title>${escapeXml(p.title)}</title><author><name>${escapeXml(p.author)}</name></author><summary>${escapeXml(p.summary)}</summary><link href="${entryUrl}" rel="alternate" type="text/html"/><link title="pdf" href="${pdfUrl}" rel="related" type="application/pdf"/><arxiv:primary_category xmlns:arxiv="http://arxiv.org/schemas/atom" term="${cat}" scheme="http://arxiv.org/schemas/atom"/><category term="${cat}" scheme="http://arxiv.org/schemas/atom"/></entry>`;
    }).join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom"><id>http://arxiv.org/api/query</id><title>ArXiv Query: ${escapeXml(q)}</title><updated>${feedUpdated}</updated><opensearch:totalResults>${fullList.length}</opensearch:totalResults><opensearch:startIndex>${paging.offset}</opensearch:startIndex><opensearch:itemsPerPage>${paging.limit}</opensearch:itemsPerPage>${entries}</feed>`;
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
    const all = [...statefulPosts, ...intentDefaults];
    const rawAfter = (url.searchParams.get("after") ?? "").trim();
    const afterId = rawAfter.startsWith("t3_") ? rawAfter.slice(3) : rawAfter;
    const afterIdx = afterId ? all.findIndex((c) => c.data.id === afterId) : -1;
    const start = afterIdx >= 0 ? afterIdx + 1 : 0;
    const children = all.slice(start, start + limit);
    const end = start + children.length;
    return {
      service: "discovery",
      response: jsonResponse(
        {
          kind: "Listing",
          data: {
            children,
            after: end < all.length ? `t3_${all[end - 1]!.data.id}` : null,
            before: start > 0 ? `t3_${all[start - 1]!.data.id}` : null,
            dist: children.length,
          },
        },
        200,
        rateHeaders,
      ),
      rateLimit: rateMeta,
    };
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
    const query = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim().toLowerCase();
    const paging = parsePaginationWindow(url, {
      defaultLimit: Math.min(limit, 8),
      zeroIndexedPage: false,
      limitParams: ["per_page", "max_results", "limit"],
      offsetParams: ["offset", "start"],
      pageParams: ["page"],
    });
    const cityCode =
      (url.searchParams.get("city") ?? "").trim().toLowerCase() ||
      inferDiscoveryCity(`${channelId} ${query}`) ||
      "nyc";
    const cityMeta = DISCOVERY_CITY_BY_CODE.get(cityCode) ?? DISCOVERY_CITIES[0]!;
    const channelLabel = `StreetVox ${cityMeta.label}`;
    const allVideos = YOUTUBE_SERIES.map((tpl, i) => {
      const hood = cityMeta.neighborhoods[i % cityMeta.neighborhoods.length]!;
      const title = tpl.titleTpl.replaceAll("{city}", cityMeta.label).replaceAll("{hood}", hood);
      const description = tpl.descTpl.replaceAll("{city}", cityMeta.label).replaceAll("{hood}", hood);
      const videoId = `vid_${cityMeta.code}_${ctx.state.seed}_${i + 1}`;
      const publishedIso = new Date(nowMs - (i + 1) * 43_200_000).toISOString();
      return {
        videoId,
        title,
        description,
        hood,
        views: tpl.baseViews + ((ctx.state.seed * 1300 + i * 2700) % 15000),
        publishedIso,
      };
    });
    const matched = query
      ? allVideos.filter((v) => `${v.title} ${v.description} ${v.hood}`.toLowerCase().includes(query))
      : allVideos;
    const fullList = matched.length > 0 ? matched : allVideos;
    const slice = fullList.slice(paging.offset, paging.offset + paging.limit);
    const entries = slice
      .map(
        (v) =>
          `<entry><yt:videoId>${escapeXml(v.videoId)}</yt:videoId><yt:channelId>${escapeXml(channelId)}</yt:channelId><title>${escapeXml(v.title)}</title><author><name>${escapeXml(channelLabel)}</name></author><published>${v.publishedIso}</published><updated>${v.publishedIso}</updated><link rel="alternate" href="https://www.youtube.com/watch?v=${encodeURIComponent(v.videoId)}"/><media:group><media:description>${escapeXml(v.description)}</media:description><media:community><media:statistics views="${v.views}"/></media:community></media:group></entry>`,
      )
      .join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><title>${escapeXml(channelLabel)}</title><yt:channelId>${escapeXml(channelId)}</yt:channelId>${entries}</feed>`;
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
    const slug = /^\/discovery\/partiful\/(?:e\/)?([A-Za-z0-9_-]+)$/.exec(path)?.[1];
    const event = slug && findPartifulEvent(getLayer2State(ctx.state), slug);
    if (!event) {
      return { service: "discovery", response: htmlResponse("Event not found", 404, rateHeaders), rateLimit: rateMeta };
    }
    const html = renderPage({
      brand: "Partiful Twin",
      title: event.title,
      body: "",
      jsonLd: [{ ...eventToJsonLd(event), organizer: { "@type": "Person", name: "Maya Host" } }],
    });
    return { service: "discovery", response: htmlResponse(html, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (path === "/discovery/openalex") {
    const filterParam = (url.searchParams.get("filter") ?? "").trim();
    const searchParam = (url.searchParams.get("search") ?? url.searchParams.get("q") ?? "").trim();
    const effectiveSearch = searchParam || "jordan";
    const hasKey = Boolean(url.searchParams.get("api_key") || req.headers.get("authorization"));
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const updatedIso = new Date(nowMs).toISOString();
    const paging = parsePaginationWindow(url, {
      defaultLimit: Math.min(limit, 15),
      zeroIndexedPage: false,
      limitParams: ["per-page", "per_page", "limit"],
      offsetParams: ["offset"],
      pageParams: ["page"],
    });
    const instFilterMatch = /last_known_institutions\.id:([^,]+)/i.exec(filterParam);
    const wantedInstIds = instFilterMatch
      ? new Set(instFilterMatch[1]!.split("|").map((s) => s.trim().replace(/^https?:\/\/openalex\.org\//i, "").toUpperCase()).filter(Boolean))
      : null;
    const explicitCity =
      (url.searchParams.get("city") ?? "").trim().toLowerCase() ||
      inferDiscoveryCity(`${filterParam} ${searchParam}`) ||
      "";
    const searchTokens = searchParam.toLowerCase().split(/[\s,+]+/).filter((t) => t.length >= 2);

    const catalog: Array<{
      readonly city: string;
      readonly institutionId: string;
      readonly works_count: number;
      readonly cited_by_count: number;
      readonly display_name: string;
      readonly institutionName: string;
      readonly record: Record<string, unknown>;
    }> = [];
    let seq = 0;
    for (const city of DISCOVERY_CITIES) {
      for (let i = 0; i < 6; i += 1) {
        seq += 1;
        const instMeta = city.institutions[i % city.institutions.length]!;
        const first = RESEARCHER_FIRST_NAMES[(seq + ctx.state.seed) % RESEARCHER_FIRST_NAMES.length]!;
        const last = RESEARCHER_LAST_NAMES[(seq * 3 + i) % RESEARCHER_LAST_NAMES.length]!;
        const id = `https://openalex.org/A${50000 + seq}`;
        const authorShortId = `A${50000 + seq}`;
        const orcid = `https://orcid.org/0000-0002-1825-${String(1000 + seq).padStart(4, "0")}`;
        const displayName = `Prof. ${first} ${last}`;
        const worksCount = 34 + ((seq * 11 + i * 7) % 95);
        const citedByCount = 1400 + ((seq * 521 + i * 313) % 8500);
        const instUrl = `https://openalex.org/${instMeta.id}`;
        const inst = {
          id: instUrl,
          ror: `https://ror.org/00000${String(1000 + seq).slice(-4)}`,
          display_name: instMeta.name,
          country_code: "US",
          type: "education",
          lineage: [instUrl],
        };
        catalog.push({
          city: city.code,
          institutionId: instMeta.id.toUpperCase(),
          works_count: worksCount,
          cited_by_count: citedByCount,
          display_name: displayName,
          institutionName: instMeta.name,
          record: {
            id,
            orcid,
            display_name: displayName,
            full_name: displayName,
            display_name_alternatives: [displayName],
            raw_author_names: [displayName],
            observed_orcids: [orcid],
            block_key: `${first.toLowerCase()}_${last.toLowerCase()}_${seq}`,
            is_claimed: false,
            relevance_score: Math.max(10, 100 - (i * 10)),
            works_count: worksCount,
            cited_by_count: citedByCount,
            awards_count: 1,
            summary_stats: {
              "2yr_mean_citedness": 3.5,
              h_index: 16 + (seq % 20),
              i10_index: 22 + (seq % 30),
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
            works_api_url: `https://api.openalex.org/works?filter=author.id:${authorShortId}`,
            awards_api_url: `https://api.openalex.org/awards?filter=author.id:${authorShortId}`,
            created_date: today,
            updated_date: updatedIso,
          },
        });
      }
    }
    let filtered = catalog;
    if (wantedInstIds && wantedInstIds.size > 0) {
      const byInst = filtered.filter((a) => wantedInstIds.has(a.institutionId));
      if (byInst.length > 0) filtered = byInst;
    } else if (explicitCity) {
      const byCity = filtered.filter((a) => a.city === explicitCity);
      if (byCity.length > 0) filtered = byCity;
    }
    if (searchTokens.length > 0) {
      const bySearch = filtered.filter((a) => {
        const hay = `${a.display_name} ${a.city} ${a.institutionName}`.toLowerCase();
        return searchTokens.some((tok) => hay.includes(tok));
      });
      if (bySearch.length > 0) filtered = bySearch;
    }
    const sortParam = (url.searchParams.get("sort") ?? "").toLowerCase();
    const sorted = [...filtered].sort((a, b) =>
      sortParam.startsWith("works_count")
        ? b.works_count - a.works_count
        : b.cited_by_count - a.cited_by_count,
    );
    const results = sorted.slice(paging.offset, paging.offset + paging.limit).map((a) => a.record);
    return {
      service: "discovery",
      response: jsonResponse(
        {
          meta: {
            count: sorted.length,
            db_response_time_ms: 8,
            page: paging.page,
            per_page: paging.limit,
            groups_count: null,
            cost_usd: 0.001,
            notice: hasKey ? "OpenAlex API" : "OpenAlex API (anonymous pool)",
            x_query: {
              oql: `get authors where text has ${effectiveSearch}`,
              x_new_oql: `get authors where text has ${effectiveSearch}`,
              oqo: {
                get_rows: "authors",
                filter_rows: [{ column_id: "text.search", value: effectiveSearch, operator: "has" }],
              },
              url: `/authors?filter=text.search%3A${encodeURIComponent(effectiveSearch)}&per_page=${paging.limit}`,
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
    const q = (url.searchParams.get("q") ?? "").trim();
    const effectiveQ = q || "robotics";
    const formsParam = (url.searchParams.get("forms") ?? "D").trim().toUpperCase() || "D";
    const paging = parsePaginationWindow(url, {
      defaultLimit: Math.min(limit, 15),
      zeroIndexedPage: false,
      limitParams: ["size", "per_page", "limit"],
      offsetParams: ["from", "offset"],
      pageParams: ["page"],
    });
    const explicitCity = (url.searchParams.get("city") ?? "").trim().toLowerCase() || inferDiscoveryCity(q) || "";
    const tokens = q.toLowerCase().replace(/["']/g, " ").split(/[\s,]+/).filter((t) => t.length >= 2);
    const catalog: Array<{
      readonly city: string;
      readonly state: string;
      readonly entityName: string;
      readonly _index: string;
      readonly _id: string;
      readonly _score: number;
      readonly _source: {
        readonly ciks: readonly string[];
        readonly display_names: readonly string[];
        readonly biz_locations: readonly string[];
        readonly biz_states: readonly string[];
        readonly inc_states: readonly string[];
        readonly form: string;
        readonly root_forms: readonly string[];
        readonly file_type: string;
        readonly file_num: readonly string[];
        readonly film_num: readonly string[];
        readonly adsh: string;
        readonly items: readonly string[];
        readonly sics: readonly string[];
        readonly sequence: number;
        readonly file_date: string;
        readonly period_ending: string;
        readonly xsl: null;
        readonly file_description: string;
      };
    }> = [];
    let seq = 0;
    for (const city of DISCOVERY_CITIES) {
      for (let i = 0; i < STARTUP_PREFIXES.length; i += 1) {
        seq += 1;
        const company = `${STARTUP_PREFIXES[i]} ${STARTUP_DOMAINS[(i + seq) % STARTUP_DOMAINS.length]} Inc.`;
        const cik = `00019${String(10000 + seq).padStart(5, "0")}`;
        const adsh = `00019${String(10000 + seq).padStart(5, "0")}-26-${String(seq).padStart(6, "0")}`;
        const fileDate = new Date(nowMs - (i + 1) * 86_400_000).toISOString().slice(0, 10);
        catalog.push({
          city: city.code,
          state: city.state,
          entityName: company,
          _index: "edgar_file",
          _id: `formd_${ctx.state.seed}_${city.code}_${i + 1}`,
          _score: Math.max(1, 10 - (i % 8)),
          _source: {
            ciks: [cik],
            display_names: [`${company}  (CIK ${cik})`],
            biz_locations: [`${city.neighborhoods[i % city.neighborhoods.length]}, ${city.locationLabel}`],
            biz_states: [city.state],
            inc_states: ["DE"],
            form: formsParam,
            root_forms: [formsParam],
            file_type: formsParam,
            file_num: [`021-5${String(10000 + seq).slice(-5)}`],
            film_num: [`261${String(10000 + seq).slice(-5)}`],
            adsh,
            items: [],
            sics: ["7372"],
            sequence: i + 1,
            file_date: fileDate,
            period_ending: fileDate,
            xsl: null,
            file_description: "Form D Notice of Exempt Offering of Securities",
          },
        });
      }
    }
    const byCity = explicitCity ? catalog.filter((f) => f.city === explicitCity) : catalog;
    const basePool = byCity.length > 0 ? byCity : catalog;
    const matched = basePool.filter((f) => {
      if (tokens.length === 0) return true;
      const hay = `${f.city} ${f.state} ${f.entityName} ${f._source.biz_locations.join(" ")}`.toLowerCase();
      return tokens.some((tok) => hay.includes(tok));
    });
    const fullList = matched.length > 0 ? matched : basePool;
    const hits = fullList
      .slice(paging.offset, paging.offset + paging.limit)
      .map(({ _index, _id, _score, _source }) => ({ _index, _id, _score, _source }));
    return {
      service: "discovery",
      response: jsonResponse(
        {
          took: 4,
          timed_out: false,
          _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
          hits: {
            total: { value: fullList.length, relation: "eq" },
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
                must: [{ match_phrase: { doc_text: effectiveQ } }],
                filter: [],
                should: [],
                must_not: [],
              },
            },
            from: paging.offset,
            size: paging.limit,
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
    const q = (url.searchParams.get("q") ?? "").trim();
    const stateFilter = (url.searchParams.get("state[id]") ?? url.searchParams.get("state") ?? "").trim().toUpperCase();
    const cCodeRaw = (url.searchParams.get("c_code[id]") ?? "").trim();
    const cCodeFilter = /^\d+$/.test(cCodeRaw) ? Number(cCodeRaw) : null;
    const nteeRaw = (url.searchParams.get("ntee[id]") ?? "").trim();
    const nteeFilter = /^[1-9]$|^10$/.test(nteeRaw) ? Number(nteeRaw) : null;
    const paging = parsePaginationWindow(url, {
      defaultLimit: Math.min(limit, 15),
      zeroIndexedPage: true,
      limitParams: ["per_page", "limit"],
      offsetParams: ["offset"],
      pageParams: ["page"],
    });
    const explicitCity =
      (url.searchParams.get("city") ?? "").trim().toLowerCase() ||
      inferDiscoveryCity(q) ||
      inferCityFromStateCode(stateFilter) ||
      "";
    const tokens = q.toLowerCase().split(/[\s,]+/).filter((t) => t.length >= 2);
    const catalog: Array<{
      readonly cityCode: string;
      readonly ein: number;
      readonly strein: string;
      readonly name: string;
      readonly sub_name: string;
      readonly city: string;
      readonly state: string;
      readonly ntee_code: string;
      readonly raw_ntee_code: string;
      readonly subseccd: number;
      readonly has_subseccd: boolean;
      readonly have_filings: null;
      readonly have_extracts: null;
      readonly have_pdfs: null;
      readonly score: number;
    }> = [];
    let seq = 0;
    for (const city of DISCOVERY_CITIES) {
      for (let i = 0; i < NONPROFIT_THEMES.length; i += 1) {
        seq += 1;
        const ein = 120_000_000 + seq * 101;
        const einStr = String(ein);
        const name = `${city.neighborhoods[i % city.neighborhoods.length]} ${NONPROFIT_THEMES[i]}`;
        catalog.push({
          cityCode: city.code,
          ein,
          strein: `${einStr.slice(0, 2)}-${einStr.slice(2)}`,
          name,
          sub_name: name,
          city: city.label,
          state: city.state,
          ntee_code: "A20",
          raw_ntee_code: "A20",
          subseccd: 3,
          has_subseccd: true,
          have_filings: null,
          have_extracts: null,
          have_pdfs: null,
          score: Math.max(1, 10 - i),
        });
      }
    }
    let filtered = catalog;
    if (stateFilter) {
      const byState = filtered.filter((o) => o.state === stateFilter);
      if (byState.length > 0) filtered = byState;
    }
    if (explicitCity) {
      const byCity = filtered.filter((o) => o.cityCode === explicitCity);
      if (byCity.length > 0) filtered = byCity;
    }
    if (tokens.length > 0) {
      const byQuery = filtered.filter((o) => `${o.name} ${o.city} ${o.state}`.toLowerCase().includes(tokens[0]!) || tokens.some((tok) => `${o.name} ${o.city} ${o.state}`.toLowerCase().includes(tok)));
      if (byQuery.length > 0) filtered = byQuery;
    }
    if (cCodeFilter !== null) {
      filtered = filtered.filter((o) => o.subseccd === cCodeFilter);
    }
    if (nteeFilter !== null) {
      const majorGroup = (code: string): number => {
        const letter = code.charAt(0).toUpperCase();
        if (letter === "A") return 1;
        if (letter === "B") return 2;
        if (letter === "C" || letter === "D") return 3;
        if (letter >= "E" && letter <= "H") return 4;
        if (letter >= "I" && letter <= "P") return 5;
        if (letter === "Q") return 6;
        if (letter >= "R" && letter <= "W") return 7;
        if (letter === "X") return 8;
        if (letter === "Y") return 9;
        return 10;
      };
      filtered = filtered.filter((o) => majorGroup(o.ntee_code) === nteeFilter);
    }
    const organizations = filtered
      .slice(paging.offset, paging.offset + paging.limit)
      .map(({ cityCode: _c, ...org }) => org);
    const numPages = Math.max(1, Math.ceil(filtered.length / paging.limit));
    return {
      service: "discovery",
      response: jsonResponse(
        {
          total_results: filtered.length,
          organizations,
          num_pages: numPages,
          cur_page: paging.page,
          page_offset: paging.offset,
          per_page: paging.limit,
          search_query: q || "community",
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
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const locn = (url.searchParams.get("query.locn") ?? "").trim();
    const term = (url.searchParams.get("query.term") ?? url.searchParams.get("q") ?? "").trim();
    const pageTokenRaw = url.searchParams.get("pageToken");
    const includeTotalCount = (url.searchParams.get("countTotal") ?? "").toLowerCase() === "true";
    const paging = parsePaginationWindow(url, {
      defaultLimit: Math.min(limit, 15),
      zeroIndexedPage: false,
      limitParams: ["pageSize", "per_page", "limit"],
      offsetParams: ["offset"],
      pageParams: ["page"],
    });
    const tokenOffset = pageTokenRaw && /^offset_(\d+)$/.test(pageTokenRaw) ? Number(pageTokenRaw.slice(7)) : null;
    const effectiveOffset = tokenOffset !== null && Number.isFinite(tokenOffset) ? tokenOffset : paging.offset;
    const explicitCity =
      (url.searchParams.get("city") ?? "").trim().toLowerCase() ||
      inferDiscoveryCity(`${locn} ${term}`) ||
      "";
    const tokens = `${locn} ${term}`.toLowerCase().split(/[\s,]+/).filter((t) => t.length >= 2);
    const catalog: Array<{
      readonly city: string;
      readonly location: string;
      readonly searchText: string;
      readonly study: Record<string, unknown>;
    }> = [];
    let seq = 0;
    for (const city of DISCOVERY_CITIES) {
      for (let i = 0; i < CLINICAL_THEMES.length; i += 1) {
        seq += 1;
        const first = RESEARCHER_FIRST_NAMES[(seq * 2 + ctx.state.seed) % RESEARCHER_FIRST_NAMES.length]!;
        const last = RESEARCHER_LAST_NAMES[(seq + i + ctx.state.seed) % RESEARCHER_LAST_NAMES.length]!;
        const piName = `Dr. ${first} ${last}`;
        const nctId = `NCT09${String(100000 + seq).padStart(6, "0")}`;
        const briefTitle = `${CLINICAL_THEMES[i]} — ${city.label} Site ${i + 1}`;
        catalog.push({
          city: city.code,
          location: city.locationLabel,
          searchText: `${city.code} ${city.locationLabel} ${briefTitle} ${city.medicalCenter} ${piName}`.toLowerCase(),
          study: {
            protocolSection: {
              identificationModule: {
                nctId,
                orgStudyIdInfo: { id: `${city.code.toUpperCase()}-2026-${String(seq).padStart(3, "0")}` },
                organization: { fullName: city.medicalCenter, class: "OTHER" },
                briefTitle,
                officialTitle: `A Clinical Study of ${CLINICAL_THEMES[i]} in ${city.label}`,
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
                  investigatorFullName: piName,
                  investigatorTitle: "Professor of Clinical Medicine",
                  investigatorAffiliation: city.medicalCenter,
                },
                leadSponsor: { name: city.medicalCenter, class: "OTHER" },
                collaborators: [{ name: `${city.label} Research Institute`, class: "OTHER" }],
              },
              oversightModule: {
                oversightHasDmc: true,
                isFdaRegulatedDrug: false,
                isFdaRegulatedDevice: false,
              },
              descriptionModule: {
                briefSummary: `Observational and behavioral ${CLINICAL_THEMES[i]!.toLowerCase()} conducted in ${city.label}.`,
                detailedDescription: "Evaluates sleep regularity, recovery, and wellness metrics across participants.",
              },
              conditionsModule: {
                conditions: ["Sleep Quality"],
                keywords: ["Sleep", "Wellness", city.label],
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
                studyPopulation: `${city.label} community volunteers`,
              },
              contactsLocationsModule: {
                overallOfficials: [
                  {
                    name: piName,
                    affiliation: city.medicalCenter,
                    role: "PRINCIPAL_INVESTIGATOR",
                  },
                ],
                locations: [
                  {
                    facility: city.medicalCenter,
                    status: "RECRUITING",
                    city: city.label,
                    state: city.stateFullName,
                    zip: city.zip,
                    country: "United States",
                    contacts: [{ name: "Study Coordinator", role: "CONTACT" }],
                    geoPoint: { lat: city.lat, lon: city.lon },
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
          },
        });
      }
    }
    const byCity = explicitCity ? catalog.filter((s) => s.city === explicitCity) : catalog;
    const basePool = byCity.length > 0 ? byCity : catalog;
    const matched = basePool.filter((s) => {
      if (tokens.length === 0) return true;
      return tokens.some((tok) => s.searchText.includes(tok));
    });
    const fullList = matched.length > 0 ? matched : basePool;
    const slice = fullList.slice(effectiveOffset, effectiveOffset + paging.limit);
    const nextOffset = effectiveOffset + slice.length;
    const nextPageToken = nextOffset < fullList.length ? `offset_${nextOffset}` : undefined;
    const studies = slice.map((s) => s.study);
    return {
      service: "discovery",
      response: jsonResponse(
        {
          ...(includeTotalCount ? { totalCount: fullList.length } : {}),
          studies,
          ...(nextPageToken ? { nextPageToken } : {}),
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
