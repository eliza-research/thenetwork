import { DAY, HOUR, SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import { publicEventScanMaxBytes } from "../../../packages/core/src/generated/publicEventCatalog.ts";
import {
  createTwinServer,
  jsonResponse,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export interface NycParkFeedRow {
  guid: string;
  link: { url: string };
  title: string;
  location: string;
  parknames: string;
  starttime: string;
  endtime: string;
  categories: string;
  coordinates: string;
  [key: string]: unknown;
}

export type PublicEventsFaultMode =
  | "none"
  | "content_range"
  | "redirect"
  | "oversized"
  | "invalid_utf8"
  | "conflicting_duplicate";

export type MunicipalCity = "nyc" | "sf" | "la" | "chicago" | "miami";

export interface MunicipalOpenDataRow {
  guid?: string;
  id?: string;
  title: string;
  description?: string;
  location?: string;
  parknames?: string;
  venue?: string;
  starttime: string;
  endtime?: string;
  categories?: string;
  link?: string | { url: string };
  [key: string]: unknown;
}

export interface PublicEventsTwinOptions {
  clock?: Clock;
  traffic?: TrafficRecorder;
  rows?: NycParkFeedRow[];
  municipalRows?: Partial<Record<MunicipalCity, MunicipalOpenDataRow[]>>;
}

export interface PublicEventsTwin {
  readonly server: TwinServer;
  readonly feedUrl: string;
  readonly municipalBaseUrl: string;
  municipalFeedUrl(city: MunicipalCity): string;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  setRows(rows: NycParkFeedRow[]): void;
  getRows(): readonly NycParkFeedRow[];
  setMunicipalRows(city: MunicipalCity, rows: MunicipalOpenDataRow[]): void;
  getMunicipalRows(city: MunicipalCity): readonly MunicipalOpenDataRow[];
  setFaultMode(mode: PublicEventsFaultMode): void;
  reset(): void;
  stop(): Promise<void>;
}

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

function formatDateSlash(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "01";
  return `${get("year")}/${get("month")}/${get("day")}`;
}

function makeDefaultRows(clock: Clock): NycParkFeedRow[] {
  const start1 = clock.now() + 2 * DAY;
  const start2 = clock.now() + 3 * DAY;
  return [
    {
      guid: "900001",
      link: { url: `https://www.nycgovparks.org/events/${formatDateSlash(start1)}/washington-square-acoustic-session` },
      title: "Evening Acoustic Session at Washington Square",
      location: "Washington Square Arch",
      parknames: "Washington Square Park",
      starttime: formatNyLocalIso(start1),
      endtime: formatNyLocalIso(start1 + 2 * HOUR),
      categories: "Music|Arts & Culture",
      coordinates: "40.7308,-73.9973",
    },
    {
      guid: "900002",
      link: { url: `https://www.nycgovparks.org/events/${formatDateSlash(start2)}/prospect-park-botanical-walk` },
      title: "Morning Botanical Walk in Prospect Park",
      location: "Grand Army Plaza Entrance",
      parknames: "Prospect Park",
      starttime: formatNyLocalIso(start2),
      endtime: formatNyLocalIso(start2 + 2 * HOUR),
      categories: "Nature|Hiking",
      coordinates: "40.6738,-73.9699",
    },
  ];
}

const SOCRATA_PATH_TO_CITY: Readonly<Record<string, MunicipalCity>> = {
  "/resource/fudw-fenu.json": "nyc",
  "/resource/pyih-qa8i.json": "sf",
  "/resource/6rrh-rzua.json": "la",
  "/resource/4ijn-s7e5.json": "chicago",
  "/resource/miami-events.json": "miami",
};

function makeDefaultMunicipalRows(clock: Clock): Record<MunicipalCity, MunicipalOpenDataRow[]> {
  const start = new Date(clock.now() + 2 * DAY).toISOString();
  const end = new Date(clock.now() + 2 * DAY + 2 * HOUR).toISOString();
  const start2 = new Date(clock.now() + 4 * DAY).toISOString();
  const end2 = new Date(clock.now() + 4 * DAY + 2 * HOUR).toISOString();
  return {
    nyc: [
      {
        guid: "muni-nyc-1",
        title: "Bryant Park Chess & Sketch Afternoon",
        description: "Free outdoor community chess and sketching tables in Bryant Park.",
        location: "Bryant Park Lawn",
        starttime: start,
        endtime: end,
        categories: "Community|Arts & Culture",
        link: "https://www.nycgovparks.org/events/bryant-park-chess",
      },
      {
        guid: "muni-nyc-2",
        title: "Central Park Birding Walk",
        description: "Guided beginner bird watching walk along the Ramble.",
        location: "Central Park Boathouse",
        starttime: start2,
        endtime: end2,
        categories: "Nature|Walking",
        link: "https://www.nycgovparks.org/events/central-park-birding",
      },
    ],
    sf: [
      {
        guid: "muni-sf-1",
        title: "Golden Gate Park Botanical Stroll",
        description: "All-ages neighborhood botanical walk through Strybing Arboretum.",
        location: "Golden Gate Park Conservatory",
        starttime: start,
        endtime: end,
        categories: "Nature|Parks",
        link: "https://data.sfgov.org/events/ggp-botanical-stroll",
      },
      {
        guid: "muni-sf-2",
        title: "Civic Center Public Library Book Swap",
        description: "Community afternoon book exchange at San Francisco Main Library.",
        location: "SF Main Library Plaza",
        starttime: start2,
        endtime: end2,
        categories: "Books|Community",
        link: "https://data.sfgov.org/events/main-library-book-swap",
      },
    ],
    la: [
      {
        guid: "muni-la-1",
        title: "Griffith Observatory Sunset Astronomy Talk",
        description: "Free public stargazing and astronomy lecture on the west lawn.",
        location: "Griffith Observatory Lawn",
        starttime: start,
        endtime: end,
        categories: "Science|Outdoors",
        link: "https://data.lacity.org/events/griffith-astronomy",
      },
      {
        guid: "muni-la-2",
        title: "Echo Park Lake Morning Paddle & Sketch",
        description: "Community drawing circle and lakeside walk for all ages.",
        location: "Echo Park Lake Boathouse",
        starttime: start2,
        endtime: end2,
        categories: "Arts|Parks",
        link: "https://data.lacity.org/events/echo-park-sketch",
      },
    ],
    chicago: [
      {
        guid: "muni-chi-1",
        title: "Millennium Park Acoustic Courtyard Concert",
        description: "Free all-ages chamber ensemble performance at Pritzker Pavilion.",
        location: "Millennium Park Pritzker Pavilion",
        starttime: start,
        endtime: end,
        categories: "Music|Community",
        link: "https://data.cityofchicago.org/events/millennium-park-concert",
      },
      {
        guid: "muni-chi-2",
        title: "Lincoln Park Conservatory Plant Tour",
        description: "Guided afternoon tour of the fern room and orchid house.",
        location: "Lincoln Park Conservatory",
        starttime: start2,
        endtime: end2,
        categories: "Nature|Education",
        link: "https://data.cityofchicago.org/events/lincoln-park-conservatory",
      },
    ],
    miami: [
      {
        guid: "muni-mia-1",
        title: "Bayfront Park Morning Yoga & Coffee Walk",
        description: "Open-air community stretch and waterfront walk along Biscayne Bay.",
        location: "Bayfront Park Amphitheater Lawn",
        starttime: start,
        endtime: end,
        categories: "Fitness|Parks",
        link: "https://www.miamidade.gov/events/bayfront-morning-walk",
      },
      {
        guid: "muni-mia-2",
        title: "Vizcaya Village Farmers Market & Crafts",
        description: "All-ages Sunday market with local crafts and historic garden stroll.",
        location: "Vizcaya Village Plaza",
        starttime: start2,
        endtime: end2,
        categories: "Community|Culture",
        link: "https://www.miamidade.gov/events/vizcaya-village-market",
      },
    ],
  };
}

function applySocrataParams(rows: Array<Record<string, unknown>>, url: URL): Array<Record<string, unknown>> {
  let outRows = rows.map((r) => structuredClone(r));
  const orderParam = url.searchParams.get("$order")?.trim();
  if (orderParam) {
    const [field, dir] = orderParam.split(/\s+/);
    const desc = dir?.toUpperCase() === "DESC";
    if (field) {
      outRows.sort((a, b) => {
        const av = String(a[field] ?? "");
        const bv = String(b[field] ?? "");
        const cmp = av < bv ? -1 : av > bv ? 1 : 0;
        return desc ? -cmp : cmp;
      });
    }
  }
  const limitParam = url.searchParams.get("$limit");
  if (limitParam !== null) {
    const limit = Number(limitParam);
    if (Number.isFinite(limit) && limit >= 0) {
      outRows = outRows.slice(0, Math.floor(limit));
    }
  }
  const selectParam = url.searchParams.get("$select")?.trim();
  if (!selectParam) return outRows;
  const fields = selectParam.split(",").map((f) => f.trim()).filter(Boolean);
  return outRows.map((row) => {
    const item: Record<string, unknown> = {};
    for (const f of fields) {
      if (Object.hasOwn(row, f)) item[f] = row[f];
    }
    return item;
  });
}

export async function createPublicEventsTwin(opts: PublicEventsTwinOptions = {}): Promise<PublicEventsTwin> {
  const clock = opts.clock ?? new SimClock();
  let rows: NycParkFeedRow[] = opts.rows ? structuredClone(opts.rows) : makeDefaultRows(clock);
  const initMunicipal = (): Record<MunicipalCity, MunicipalOpenDataRow[]> => {
    const base = makeDefaultMunicipalRows(clock);
    if (opts.municipalRows) {
      for (const city of ["nyc", "sf", "la", "chicago", "miami"] as const) {
        if (opts.municipalRows[city]) base[city] = structuredClone(opts.municipalRows[city]!);
      }
    }
    return base;
  };
  let municipalRows = initMunicipal();
  let faultMode: PublicEventsFaultMode = "none";

  const resetState = () => {
    rows = opts.rows ? structuredClone(opts.rows) : makeDefaultRows(clock);
    municipalRows = initMunicipal();
    faultMode = "none";
  };

  let server!: TwinServer;
  server = await createTwinServer({
    service: "public-events",
    clock,
    traffic: opts.traffic,
    onReset: () => resetState(),
    getState: () => ({
      service: "public-events",
      recordedRequests: server.records().length,
      armedFaults: server.faults.list().length,
      rows: rows.length,
      municipalCounts: {
        nyc: municipalRows.nyc.length,
        sf: municipalRows.sf.length,
        la: municipalRows.la.length,
        chicago: municipalRows.chicago.length,
        miami: municipalRows.miami.length,
      },
      faultMode,
    }),
    handler: async ({ req, url }) => {
      if (req.method !== "GET") {
        return jsonResponse({ error: `Unknown path ${url.pathname}` }, 404);
      }

      const muniMatch = /^\/municipal\/(nyc|sf|la|chicago|miami)\.json$/.exec(url.pathname);
      const socrataCity = SOCRATA_PATH_TO_CITY[url.pathname];
      const muniCity = (muniMatch?.[1] as MunicipalCity | undefined) ?? socrataCity;
      if (muniCity) {
        return jsonResponse(applySocrataParams(municipalRows[muniCity], url), 200);
      }

      if (url.pathname !== "/resource/w3wp-dpdi.json") {
        return jsonResponse({ error: `Unknown path ${url.pathname}` }, 404);
      }

      if (faultMode === "redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: `${url.origin}/resource/redirected.json` },
        });
      }

      if (faultMode === "invalid_utf8") {
        return new Response(new Uint8Array([0x5b, 0xff, 0xfe, 0xfd, 0x5d]), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (faultMode === "oversized") {
        const padding = "x".repeat(publicEventScanMaxBytes + 4096);
        const huge = JSON.stringify([{ guid: "999999", title: padding }]);
        return new Response(huge, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      const outRows: Array<Record<string, unknown>> = rows.map((r) => structuredClone(r));
      if (faultMode === "conflicting_duplicate" && outRows.length > 0) {
        const dup = structuredClone(outRows[0]!);
        dup.title = `${String(dup.title)} (Conflicting Duplicate)`;
        outRows.push(dup);
      }

      const projected = applySocrataParams(outRows, url);
      const headers: Record<string, string> = {};
      if (faultMode === "content_range") {
        headers["content-range"] = `items 0-${Math.max(0, projected.length - 1)}/1000`;
      }

      return jsonResponse(projected, 200, headers);
    },
  });

  return {
    server,
    feedUrl: `${server.origin}/resource/w3wp-dpdi.json`,
    municipalBaseUrl: `${server.origin}/municipal`,
    municipalFeedUrl: (city) => `${server.origin}/municipal/${city}.json`,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    setRows(next) {
      rows = structuredClone(next);
    },
    getRows: () => structuredClone(rows),
    setMunicipalRows(city, next) {
      municipalRows[city] = structuredClone(next);
    },
    getMunicipalRows: (city) => structuredClone(municipalRows[city]),
    setFaultMode(mode) {
      faultMode = mode;
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      resetState();
    },
    stop: () => server.stop(),
  };
}
