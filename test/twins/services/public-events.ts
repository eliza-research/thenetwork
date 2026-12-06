import { DAY, HOUR, SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import { publicEventScanMaxBytes } from "../../../packages/core/src/generated/publicEventCatalog.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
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

function makeOpenDataDatasetRows(clock: Clock): Record<string, Array<Record<string, unknown>>> {
  const isoDate = new Date(clock.now() - 2 * DAY).toISOString();
  return {
    "/resource/ecmv-9xxi.json": [
      {
        restaurant_name: "Radio Coffee & Beer",
        address: "4204 Manchaca Rd, Austin, TX 78704",
        zip_code: "78704",
        inspection_date: isoDate,
        score: "98",
        facility_id: "atx-fac-101",
      },
      {
        restaurant_name: "Lazarus Brewing Co",
        address: "1902 E 6th St, Austin, TX 78702",
        zip_code: "78702",
        inspection_date: isoDate,
        score: "96",
        facility_id: "atx-fac-102",
      },
    ],
    "/resource/43nn-pn8j.json": [
      {
        camis: "50123456",
        dba: "MACDOUGAL ROASTERS CAFE",
        boro: "Manhattan",
        building: "112",
        street: "MACDOUGAL ST",
        zipcode: "10012",
        cuisine_description: "Coffee/Tea",
        inspection_date: isoDate,
        grade: "A",
        score: "7",
        latitude: "40.7298",
        longitude: "-74.0005",
      },
      {
        camis: "50123457",
        dba: "PARK SLOPE BOOKSHOP TEA",
        boro: "Brooklyn",
        building: "245",
        street: "7TH AVE",
        zipcode: "11215",
        cuisine_description: "Cafe/Coffee/Tea",
        inspection_date: isoDate,
        grade: "A",
        score: "9",
        latitude: "40.6701",
        longitude: "-73.9803",
      },
    ],
    "/resource/9s3h-dpkz.json": [
      {
        licensepermitid: "0340-26-10001",
        legacyserialnumber: "1340001",
        premisesname: "WEST VILLAGE WINE SALON LLC",
        dba: "WEST VILLAGE WINE SALON",
        actualaddressofpremises: "184 BLEECKER ST",
        city: "NEW YORK",
        state: "NY",
        zipcode: "10012",
        premisescounty: "NEW YORK",
        county_name_desc: "NEW YORK",
        licenseclassname: "On-Premises Liquor",
      },
    ],
    "/resource/hrvs-fxs2.json": [
      {
        license_serial_number: "1349001",
        premises_name: "GREENPOINT LISTENING BAR INC",
        dba: "GREENPOINT LISTENING BAR",
        address: "88 FRANKLIN ST",
        city: "BROOKLYN",
        state: "NY",
        zip: "11222",
        county_name_desc: "KINGS",
        principal_name: "Alex Rivera",
        application_status: "Pending",
      },
    ],
  };
}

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
  const initMunicipal = (): Record<MunicipalCity, MunicipalOpenDataRow[]> => {
    const base = makeDefaultMunicipalRows(clock);
    if (opts.municipalRows) {
      for (const city of ["nyc", "sf", "la", "chicago", "miami"] as const) {
        if (opts.municipalRows[city]) base[city] = structuredClone(opts.municipalRows[city]!);
      }
    }
    return base;
  };

  interface PublicEventsState {
    rows: NycParkFeedRow[];
    municipalRows: Record<MunicipalCity, MunicipalOpenDataRow[]>;
    datasetRows: Record<string, Array<Record<string, unknown>>>;
    faultMode: PublicEventsFaultMode;
  }

  const store = new NamespaceStore<PublicEventsState>(() => ({
    rows: opts.rows ? structuredClone(opts.rows) : makeDefaultRows(clock),
    municipalRows: initMunicipal(),
    datasetRows: makeOpenDataDatasetRows(clock),
    faultMode: "none",
  }));

  let server!: TwinServer;
  server = await createTwinServer({
    service: "public-events",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "public-events",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        rows: st.rows.length,
        municipalCounts: {
          nyc: st.municipalRows.nyc.length,
          sf: st.municipalRows.sf.length,
          la: st.municipalRows.la.length,
          chicago: st.municipalRows.chicago.length,
          miami: st.municipalRows.miami.length,
        },
        faultMode: st.faultMode,
      };
    },
    handler: async ({ req, url, namespace }) => {
      const st = store.get(namespace);
      if (req.method !== "GET") {
        return jsonResponse({ error: `Unknown path ${url.pathname}` }, 404);
      }

      const extraDataset = st.datasetRows[url.pathname];
      if (extraDataset) {
        return jsonResponse(applySocrataParams(extraDataset, url), 200);
      }

      const muniMatch = /^\/municipal\/(nyc|sf|la|chicago|miami)\.json$/.exec(url.pathname);
      const socrataCity = SOCRATA_PATH_TO_CITY[url.pathname];
      const muniCity = (muniMatch?.[1] as MunicipalCity | undefined) ?? socrataCity;
      if (muniCity) {
        return jsonResponse(applySocrataParams(st.municipalRows[muniCity], url), 200);
      }

      if (url.pathname !== "/resource/w3wp-dpdi.json") {
        return jsonResponse({ error: `Unknown path ${url.pathname}` }, 404);
      }

      if (st.faultMode === "redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: `${url.origin}/resource/redirected.json` },
        });
      }

      if (st.faultMode === "invalid_utf8") {
        return new Response(new Uint8Array([0x5b, 0xff, 0xfe, 0xfd, 0x5d]), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (st.faultMode === "oversized") {
        const padding = "x".repeat(publicEventScanMaxBytes + 4096);
        const huge = JSON.stringify([{ guid: "999999", title: padding }]);
        return new Response(huge, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      const outRows: Array<Record<string, unknown>> = st.rows.map((r) => structuredClone(r));
      if (st.faultMode === "conflicting_duplicate" && outRows.length > 0) {
        const dup = structuredClone(outRows[0]!);
        dup.title = `${String(dup.title)} (Conflicting Duplicate)`;
        outRows.push(dup);
      }

      const projected = applySocrataParams(outRows, url);
      const headers: Record<string, string> = {};
      if (st.faultMode === "content_range") {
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
      store.defaultState.rows = structuredClone(next);
    },
    getRows: () => structuredClone(store.defaultState.rows),
    setMunicipalRows(city, next) {
      store.defaultState.municipalRows[city] = structuredClone(next);
    },
    getMunicipalRows: (city) => structuredClone(store.defaultState.municipalRows[city]),
    setFaultMode(mode) {
      store.defaultState.faultMode = mode;
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
