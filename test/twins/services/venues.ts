import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export interface GooglePlaceRecord {
  id: string;
  displayName: { text: string; languageCode?: string };
  formattedAddress: string;
  location: { latitude: number; longitude: number };
  priceLevel:
    | "PRICE_LEVEL_FREE"
    | "PRICE_LEVEL_INEXPENSIVE"
    | "PRICE_LEVEL_MODERATE"
    | "PRICE_LEVEL_EXPENSIVE"
    | "PRICE_LEVEL_VERY_EXPENSIVE";
  businessStatus: "OPERATIONAL" | "CLOSED_TEMPORARILY" | "CLOSED_PERMANENTLY";
  currentOpeningHours?: {
    openNow: boolean;
    periods: Array<{
      open: { day: number; hour: number; minute: number };
      close: { day: number; hour: number; minute: number };
    }>;
  };
  types: string[];
  rating?: number;
  servesVegetarianFood?: boolean;
  accessibilityOptions?: {
    wheelchairAccessibleEntrance?: boolean;
    wheelchairAccessibleSeating?: boolean;
    wheelchairAccessibleRestroom?: boolean;
  };
  goodForChildren?: boolean;
  goodForGroups?: boolean;
  servesBeer?: boolean;
  servesWine?: boolean;
  servesCocktails?: boolean;
  reservable?: boolean;
  outdoorSeating?: boolean;
}

export interface YelpMcpSignalsRecord {
  noiseLevel?: "quiet" | "conversational" | "lively" | "loud";
  servesVegetarian?: boolean;
  servesVegan?: boolean;
  halalFriendly?: boolean;
  glutenFreeFriendly?: boolean;
  alcoholCentric?: boolean;
  goodForGroups?: boolean;
  rating?: number;
  reviewCount?: number;
}

export interface YelpBusinessRecord {
  id: string;
  name: string;
  is_closed: boolean;
  coordinates: { latitude: number; longitude: number };
  location: { address1: string; display_address: string[] };
  categories: Array<{ alias: string; title: string }>;
  price?: string;
  rating?: number;
  review_count?: number;
  hours?: Array<{
    is_open_now: boolean;
    open: Array<{ day: number; start: string; end: string; is_overnight?: boolean }>;
  }>;
}

export interface VenuesTwinOptions {
  googleApiKey?: string;
  yelpApiKey?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface VenuesTwin {
  readonly google: TwinServer;
  readonly yelp: TwinServer;
  readonly googleApiKey: string;
  readonly yelpApiKey: string;
  readonly googleBaseUrl: string;
  readonly yelpBaseUrl: string;
  readonly yelpMcpUrl: string;
  fault(rule: FaultRule): void;
  faultGoogle(rule: FaultRule): void;
  faultYelp(rule: FaultRule): void;
  clearFaults(): void;
  upsertGooglePlace(place: GooglePlaceRecord): void;
  setGoogleStatus(placeId: string, status: GooglePlaceRecord["businessStatus"], openNow?: boolean): void;
  upsertYelpBusiness(biz: YelpBusinessRecord): void;
  setYelpClosed(businessId: string, isClosed: boolean, isOpenNow?: boolean): void;
  setYelpMcpSignals(venueOrYelpId: string, signals: YelpMcpSignalsRecord): void;
  reset(): void;
  stop(): Promise<void>;
}

function defaultGooglePlaces(): GooglePlaceRecord[] {
  const dailyPeriods = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
    open: { day, hour: 8, minute: 0 },
    close: { day, hour: 21, minute: 0 },
  }));
  return [
    {
      id: "ChIJ_twin_nyc_cafe_01",
      displayName: { text: "Twin Roasters Coffee", languageCode: "en" },
      formattedAddress: "112 MacDougal St, New York, NY 10012",
      location: { latitude: 40.7298, longitude: -74.0005 },
      priceLevel: "PRICE_LEVEL_MODERATE",
      businessStatus: "OPERATIONAL",
      currentOpeningHours: { openNow: true, periods: dailyPeriods },
      types: ["coffee_shop", "cafe"],
      rating: 4.6,
      servesVegetarianFood: true,
      accessibilityOptions: {
        wheelchairAccessibleEntrance: true,
        wheelchairAccessibleSeating: true,
        wheelchairAccessibleRestroom: true,
      },
      goodForChildren: true,
      goodForGroups: true,
      servesBeer: false,
      servesWine: false,
      servesCocktails: false,
      reservable: false,
      outdoorSeating: true,
    },
    {
      id: "ChIJ_twin_nyc_book_02",
      displayName: { text: "Twin Page Bookstore Cafe", languageCode: "en" },
      formattedAddress: "245 E 10th St, New York, NY 10003",
      location: { latitude: 40.7291, longitude: -73.9845 },
      priceLevel: "PRICE_LEVEL_INEXPENSIVE",
      businessStatus: "OPERATIONAL",
      currentOpeningHours: { openNow: true, periods: dailyPeriods },
      types: ["book_store", "cafe"],
      rating: 4.7,
      servesVegetarianFood: true,
      accessibilityOptions: {
        wheelchairAccessibleEntrance: true,
        wheelchairAccessibleSeating: true,
        wheelchairAccessibleRestroom: false,
      },
      goodForChildren: true,
      goodForGroups: true,
      servesBeer: false,
      servesWine: false,
      servesCocktails: false,
      reservable: false,
      outdoorSeating: false,
    },
  ];
}

function defaultYelpBusinesses(): YelpBusinessRecord[] {
  const dailyOpen = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
    day,
    start: "0800",
    end: "2100",
    is_overnight: false,
  }));
  return [
    {
      id: "twin-yelp-cafe-01",
      name: "Bleecker Twin Espresso",
      is_closed: false,
      coordinates: { latitude: 40.7315, longitude: -74.0029 },
      location: { address1: "281 Bleecker St", display_address: ["281 Bleecker St", "New York, NY 10014"] },
      categories: [{ alias: "coffee", title: "Coffee & Tea" }],
      price: "$$",
      rating: 4.5,
      review_count: 342,
      hours: [{ is_open_now: true, open: dailyOpen }],
    },
    {
      id: "twin-yelp-bakery-02",
      name: "East Village Twin Bakery",
      is_closed: false,
      coordinates: { latitude: 40.7265, longitude: -73.9815 },
      location: { address1: "145 Ave A", display_address: ["145 Ave A", "New York, NY 10009"] },
      categories: [{ alias: "bakeries", title: "Bakeries" }],
      price: "$",
      rating: 4.4,
      review_count: 198,
      hours: [{ is_open_now: true, open: dailyOpen }],
    },
  ];
}

/**
 * Project a Google Places object strictly by `x-goog-fieldmask` (dot-separated fields).
 */
function projectGoogleFields(record: Record<string, unknown>, fieldMask: string, stripPrefix?: string): Record<string, unknown> {
  const tokens = fieldMask
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.includes("*")) return { ...record };

  const out: Record<string, unknown> = {};
  for (const token of tokens) {
    let field = token;
    if (stripPrefix) {
      if (field === stripPrefix || field === `${stripPrefix}.*`) return { ...record };
      if (!field.startsWith(`${stripPrefix}.`)) continue;
      field = field.slice(stripPrefix.length + 1);
    }
    const topKey = field.split(".")[0]!;
    if (Object.hasOwn(record, topKey) && record[topKey] !== undefined) {
      out[topKey] = record[topKey];
    }
  }
  return out;
}

export async function createVenuesTwin(opts: VenuesTwinOptions = {}): Promise<VenuesTwin> {
  const clock = opts.clock ?? new SimClock();
  const googleApiKey = opts.googleApiKey ?? "twin-google-places-api-key";
  const yelpApiKey = opts.yelpApiKey ?? "twin-yelp-fusion-api-key";

  interface VenuesState {
    googlePlaces: Map<string, GooglePlaceRecord>;
    yelpBusinesses: Map<string, YelpBusinessRecord>;
    yelpMcpSignals: Map<string, YelpMcpSignalsRecord>;
  }

  const makeGoogleMap = (): Map<string, GooglePlaceRecord> => {
    const map = new Map<string, GooglePlaceRecord>();
    for (const p of defaultGooglePlaces()) map.set(p.id, structuredClone(p));
    return map;
  };

  const makeYelpMap = (): Map<string, YelpBusinessRecord> => {
    const map = new Map<string, YelpBusinessRecord>();
    for (const b of defaultYelpBusinesses()) map.set(b.id, structuredClone(b));
    return map;
  };

  const store = new NamespaceStore<VenuesState>(() => ({
    googlePlaces: makeGoogleMap(),
    yelpBusinesses: makeYelpMap(),
    yelpMcpSignals: new Map(),
  }));

  let google!: TwinServer;
  google = await createTwinServer({
    service: "venues-google",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => {
      if (!ns) {
        store.reset();
        return;
      }
      store.get(ns).googlePlaces = makeGoogleMap();
    },
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "venues-google",
        namespace: ns ?? "default",
        recordedRequests: google.records().length,
        armedFaults: google.faults.list().length,
        googlePlaces: st.googlePlaces.size,
        placeIds: [...st.googlePlaces.keys()].sort(),
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      const key = req.headers.get("x-goog-api-key") ?? "";
      if (key !== googleApiKey) {
        return jsonResponse(
          { error: { code: 403, message: "API key not valid. Please pass a valid API key.", status: "PERMISSION_DENIED" } },
          403,
        );
      }

      const fieldMask = req.headers.get("x-goog-fieldmask")?.trim() ?? "";
      if (!fieldMask) {
        return jsonResponse(
          { error: { code: 400, message: "FieldMask is a required parameter.", status: "INVALID_ARGUMENT" } },
          400,
        );
      }

      if (req.method === "POST" && url.pathname === "/v1/places:searchNearby") {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ error: { code: 400, message: "Invalid JSON", status: "INVALID_ARGUMENT" } }, 400);
        }
        const maxCount =
          typeof body.maxResultCount === "number" && Number.isFinite(body.maxResultCount)
            ? Math.max(1, Math.min(20, Math.floor(body.maxResultCount)))
            : 20;
        const projected = [...st.googlePlaces.values()]
          .slice(0, maxCount)
          .map((p) => projectGoogleFields(p as unknown as Record<string, unknown>, fieldMask, "places"));
        return jsonResponse({ places: projected });
      }

      const detailMatch = /^\/v1\/places\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && detailMatch) {
        const placeId = decodeURIComponent(detailMatch[1]!);
        const place = st.googlePlaces.get(placeId);
        if (!place) {
          return jsonResponse({ error: { code: 404, message: "Place not found", status: "NOT_FOUND" } }, 404);
        }
        return jsonResponse(projectGoogleFields(place as unknown as Record<string, unknown>, fieldMask));
      }

      return jsonResponse({ error: { code: 404, message: `Unknown path ${url.pathname}`, status: "NOT_FOUND" } }, 404);
    },
  });

  let yelp!: TwinServer;
  yelp = await createTwinServer({
    service: "venues-yelp",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => {
      if (!ns) {
        store.reset();
        return;
      }
      const st = store.get(ns);
      st.yelpBusinesses = makeYelpMap();
      st.yelpMcpSignals.clear();
    },
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "venues-yelp",
        namespace: ns ?? "default",
        recordedRequests: yelp.records().length,
        armedFaults: yelp.faults.list().length,
        yelpBusinesses: st.yelpBusinesses.size,
        businessIds: [...st.yelpBusinesses.keys()].sort(),
        yelpMcpSignals: st.yelpMcpSignals.size,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${yelpApiKey}`) {
        return jsonResponse(
          { error: { code: "UNAUTHORIZED_ACCESS_TOKEN", description: "The access token provided is invalid." } },
          401,
        );
      }

      if (req.method === "POST" && (url.pathname === "/mcp" || url.pathname === "/mcp/yelp")) {
        let rpc: { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown> } };
        try {
          rpc = JSON.parse(bodyText) as typeof rpc;
        } catch {
          return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
        }
        if (rpc.method !== "tools/call" || rpc.params?.name !== "yelp_venue_tiebreak") {
          return jsonResponse({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Method not found" } }, 400);
        }
        const args = rpc.params?.arguments ?? {};
        const yelpId = typeof args.yelpId === "string" ? args.yelpId : "";
        const venueId = typeof args.venueId === "string" ? args.venueId : "";
        const override = st.yelpMcpSignals.get(yelpId) ?? st.yelpMcpSignals.get(venueId);
        const biz = yelpId ? st.yelpBusinesses.get(yelpId) : undefined;
        const aliases = (biz?.categories ?? []).map((c) => c.alias.toLowerCase());
        const inferredAlcohol = aliases.some((a) => a.includes("bar") || a.includes("brewer") || a.includes("cocktail"));
        const payload: YelpMcpSignalsRecord = {
          noiseLevel: override?.noiseLevel ?? "conversational",
          servesVegetarian: override?.servesVegetarian ?? true,
          servesVegan: override?.servesVegan ?? false,
          halalFriendly: override?.halalFriendly ?? false,
          glutenFreeFriendly: override?.glutenFreeFriendly ?? true,
          alcoholCentric: override?.alcoholCentric ?? inferredAlcohol,
          goodForGroups: override?.goodForGroups ?? true,
          rating: override?.rating ?? biz?.rating ?? 4.5,
          reviewCount: override?.reviewCount ?? biz?.review_count ?? 180,
        };
        return jsonResponse({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: {
            structuredContent: payload,
            content: [{ type: "text", text: JSON.stringify(payload) }],
          },
        });
      }

      if (req.method === "GET" && url.pathname === "/v3/businesses/search") {
        const limitRaw = Number(url.searchParams.get("limit") ?? "20");
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 20;
        const list = [...st.yelpBusinesses.values()].slice(0, limit);
        return jsonResponse({ businesses: list, total: list.length });
      }

      const detailMatch = /^\/v3\/businesses\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && detailMatch) {
        const id = decodeURIComponent(detailMatch[1]!);
        const biz = st.yelpBusinesses.get(id);
        if (!biz) {
          return jsonResponse({ error: { code: "BUSINESS_NOT_FOUND", description: "Business not found" } }, 404);
        }
        return jsonResponse(biz);
      }

      return jsonResponse({ error: { code: "NOT_FOUND", description: `Unknown path ${url.pathname}` } }, 404);
    },
  });

  return {
    google,
    yelp,
    googleApiKey,
    yelpApiKey,
    googleBaseUrl: `${google.origin}/v1`,
    yelpBaseUrl: `${yelp.origin}/v3`,
    yelpMcpUrl: `${yelp.origin}/mcp`,
    fault(rule) {
      google.fault(rule);
      yelp.fault(rule);
    },
    faultGoogle: (rule) => google.fault(rule),
    faultYelp: (rule) => yelp.fault(rule),
    clearFaults() {
      google.clearFaults();
      yelp.clearFaults();
    },
    upsertGooglePlace(place) {
      store.defaultState.googlePlaces.set(place.id, structuredClone(place));
    },
    setGoogleStatus(placeId, status, openNow) {
      const p = store.defaultState.googlePlaces.get(placeId);
      if (!p) throw new Error(`Unknown Google Place: ${placeId}`);
      p.businessStatus = status;
      if (p.currentOpeningHours) {
        p.currentOpeningHours.openNow = openNow ?? status === "OPERATIONAL";
      }
    },
    upsertYelpBusiness(biz) {
      store.defaultState.yelpBusinesses.set(biz.id, structuredClone(biz));
    },
    setYelpClosed(businessId, isClosed, isOpenNow) {
      const b = store.defaultState.yelpBusinesses.get(businessId);
      if (!b) throw new Error(`Unknown Yelp Business: ${businessId}`);
      b.is_closed = isClosed;
      if (b.hours?.[0]) {
        b.hours[0].is_open_now = isOpenNow ?? !isClosed;
      }
    },
    setYelpMcpSignals(venueOrYelpId, signals) {
      store.defaultState.yelpMcpSignals.set(venueOrYelpId, structuredClone(signals));
    },
    reset() {
      google.clearFaults();
      google.clearTraffic();
      yelp.clearFaults();
      yelp.clearTraffic();
      store.reset();
    },
    async stop() {
      await Promise.all([google.stop(), yelp.stop()]);
    },
  };
}
