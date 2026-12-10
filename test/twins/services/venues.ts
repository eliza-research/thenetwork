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
  name?: string;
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
      close?: { day: number; hour: number; minute: number };
    }>;
  };
  regularOpeningHours?: {
    openNow: boolean;
    periods: Array<{
      open: { day: number; hour: number; minute: number };
      close?: { day: number; hour: number; minute: number };
    }>;
  };
  types: string[];
  rating?: number;
  userRatingCount?: number;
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
  alias?: string;
  name: string;
  image_url?: string;
  is_closed: boolean;
  url?: string;
  transactions?: string[];
  phone?: string;
  display_phone?: string;
  distance?: number;
  coordinates: { latitude: number; longitude: number };
  location: {
    address1: string;
    city?: string;
    zip_code?: string;
    country?: string;
    state?: string;
    display_address: string[];
  };
  categories: Array<{ alias: string; title: string }>;
  price?: string;
  rating?: number;
  review_count?: number;
  hours?: Array<{
    hours_type?: string;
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
      name: "places/ChIJ_twin_nyc_cafe_01",
      displayName: { text: "Twin Roasters Coffee", languageCode: "en" },
      formattedAddress: "112 MacDougal St, New York, NY 10012",
      location: { latitude: 40.7298, longitude: -74.0005 },
      priceLevel: "PRICE_LEVEL_MODERATE",
      businessStatus: "OPERATIONAL",
      currentOpeningHours: { openNow: true, periods: dailyPeriods },
      regularOpeningHours: { openNow: true, periods: dailyPeriods },
      types: ["coffee_shop", "cafe"],
      rating: 4.6,
      userRatingCount: 412,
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
      name: "places/ChIJ_twin_nyc_book_02",
      displayName: { text: "Twin Page Bookstore Cafe", languageCode: "en" },
      formattedAddress: "245 E 10th St, New York, NY 10003",
      location: { latitude: 40.7291, longitude: -73.9845 },
      priceLevel: "PRICE_LEVEL_INEXPENSIVE",
      businessStatus: "OPERATIONAL",
      currentOpeningHours: { openNow: true, periods: dailyPeriods },
      regularOpeningHours: { openNow: true, periods: dailyPeriods },
      types: ["book_store", "cafe"],
      rating: 4.7,
      userRatingCount: 289,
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
      alias: "bleecker-twin-espresso-new-york",
      name: "Bleecker Twin Espresso",
      image_url: "https://s3-media0.fl.yelpcdn.com/bphoto/twin-yelp-cafe-01/o.jpg",
      is_closed: false,
      url: "https://www.yelp.com/biz/bleecker-twin-espresso-new-york",
      transactions: ["pickup"],
      phone: "+12125550191",
      display_phone: "(212) 555-0191",
      coordinates: { latitude: 40.7315, longitude: -74.0029 },
      location: {
        address1: "281 Bleecker St",
        city: "New York",
        zip_code: "10014",
        country: "US",
        state: "NY",
        display_address: ["281 Bleecker St", "New York, NY 10014"],
      },
      categories: [{ alias: "coffee", title: "Coffee & Tea" }],
      price: "$$",
      rating: 4.5,
      review_count: 342,
      hours: [{ hours_type: "REGULAR", is_open_now: true, open: dailyOpen }],
    },
    {
      id: "twin-yelp-bakery-02",
      alias: "east-village-twin-bakery-new-york",
      name: "East Village Twin Bakery",
      image_url: "https://s3-media0.fl.yelpcdn.com/bphoto/twin-yelp-bakery-02/o.jpg",
      is_closed: false,
      url: "https://www.yelp.com/biz/east-village-twin-bakery-new-york",
      transactions: ["pickup"],
      phone: "+12125550192",
      display_phone: "(212) 555-0192",
      coordinates: { latitude: 40.7265, longitude: -73.9815 },
      location: {
        address1: "145 Ave A",
        city: "New York",
        zip_code: "10009",
        country: "US",
        state: "NY",
        display_address: ["145 Ave A", "New York, NY 10009"],
      },
      categories: [
        { alias: "bakeries", title: "Bakeries" },
        { alias: "cafes", title: "Cafes" },
      ],
      price: "$",
      rating: 4.4,
      review_count: 198,
      hours: [{ hours_type: "REGULAR", is_open_now: true, open: dailyOpen }],
    },
  ];
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function copyNestedField(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  parts: readonly string[],
): void {
  if (parts.length === 0) return;
  const [head, ...rest] = parts as [string, ...string[]];
  if (!Object.hasOwn(source, head) || source[head] === undefined) return;
  const val = source[head];
  if (rest.length === 0 || rest[0] === "*") {
    target[head] = structuredClone(val);
    return;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const existing =
      target[head] && typeof target[head] === "object" && !Array.isArray(target[head])
        ? (target[head] as Record<string, unknown>)
        : {};
    copyNestedField(val as Record<string, unknown>, existing, rest);
    if (Object.keys(existing).length > 0) {
      target[head] = existing;
    }
  }
}

/**
 * Project a Google Places object strictly by `x-goog-fieldmask` (supports nested dot-separated paths).
 */
function projectGoogleFields(record: Record<string, unknown>, fieldMask: string, stripPrefix?: string): Record<string, unknown> {
  const tokens = fieldMask
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.includes("*")) return structuredClone(record);

  const out: Record<string, unknown> = {};
  for (const token of tokens) {
    let field = token;
    if (stripPrefix) {
      if (field === stripPrefix || field === `${stripPrefix}.*`) return structuredClone(record);
      if (!field.startsWith(`${stripPrefix}.`)) continue;
      field = field.slice(stripPrefix.length + 1);
    }
    const parts = field.split(".").filter(Boolean);
    copyNestedField(record, out, parts);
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
        const includedTypes = Array.isArray(body.includedTypes)
          ? body.includedTypes.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
          : [];
        const excludedTypes = Array.isArray(body.excludedTypes)
          ? body.excludedTypes.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
          : [];
        const circle =
          body.locationRestriction &&
          typeof body.locationRestriction === "object" &&
          (body.locationRestriction as { circle?: unknown }).circle &&
          typeof (body.locationRestriction as { circle?: unknown }).circle === "object"
            ? ((body.locationRestriction as { circle: { center?: { latitude?: unknown; longitude?: unknown }; radius?: unknown } }).circle)
            : undefined;
        const centerLat = typeof circle?.center?.latitude === "number" && Number.isFinite(circle.center.latitude) ? circle.center.latitude : undefined;
        const centerLng = typeof circle?.center?.longitude === "number" && Number.isFinite(circle.center.longitude) ? circle.center.longitude : undefined;
        const radiusMeters = typeof circle?.radius === "number" && Number.isFinite(circle.radius) && circle.radius > 0 ? circle.radius : undefined;

        const filtered = [...st.googlePlaces.values()].filter((p) => {
          if (includedTypes.length > 0 && !p.types.some((t) => includedTypes.includes(t))) return false;
          if (excludedTypes.length > 0 && p.types.some((t) => excludedTypes.includes(t))) return false;
          if (centerLat !== undefined && centerLng !== undefined && radiusMeters !== undefined) {
            const dist = haversineMeters(centerLat, centerLng, p.location.latitude, p.location.longitude);
            if (dist > radiusMeters) return false;
          }
          return true;
        });
        const projected = filtered
          .slice(0, maxCount)
          .map((p) => projectGoogleFields(p as unknown as Record<string, unknown>, fieldMask, "places"));
        return jsonResponse({ places: projected });
      }

      if (req.method === "POST" && url.pathname === "/v1/places:searchText") {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ error: { code: 400, message: "Invalid JSON", status: "INVALID_ARGUMENT" } }, 400);
        }
        const textQuery = typeof body.textQuery === "string" ? body.textQuery.trim().toLowerCase() : "";
        const maxCount =
          typeof body.pageSize === "number" && Number.isFinite(body.pageSize)
            ? Math.max(1, Math.min(20, Math.floor(body.pageSize)))
            : 20;
        const filtered = [...st.googlePlaces.values()].filter((p) => {
          if (!textQuery) return true;
          const hay = `${p.displayName.text} ${p.formattedAddress} ${p.types.join(" ")}`.toLowerCase();
          return textQuery.split(/\s+/).some((w) => w.length >= 2 && hay.includes(w));
        });
        const projected = filtered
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
        const sessionHeaders = {
          "mcp-session-id": req.headers.get("mcp-session-id") ?? "yelp-mcp-twin-session-1",
        };
        if (rpc.method === "initialize") {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpc.id ?? 1,
              result: {
                protocolVersion: "2025-03-26",
                serverInfo: { name: "yelp-mcp-twin", version: "1.0.0" },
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
              id: rpc.id ?? 1,
              result: {
                tools: [
                  {
                    name: "yelp_agent",
                    description: "Natural-language local business search and Q&A powered by Yelp AI API",
                    inputSchema: {
                      type: "object",
                      properties: {
                        query: { type: "string" },
                        chat_id: { type: "string" },
                        user_context: { type: "object" },
                      },
                      required: ["query"],
                    },
                  },
                  {
                    name: "yelp_venue_tiebreak",
                    description: "Structured venue tiebreak signals for a candidate Yelp venue",
                    inputSchema: {
                      type: "object",
                      properties: {
                        yelpId: { type: "string" },
                        venueId: { type: "string" },
                      },
                    },
                  },
                ],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (rpc.method !== "tools/call") {
          return jsonResponse({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Method not found" } }, 200, sessionHeaders);
        }
        const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
        const args = rpc.params?.arguments ?? {};
        if (toolName === "yelp_agent") {
          const queryStr = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
          const chatId = typeof args.chat_id === "string" && args.chat_id.trim() ? args.chat_id.trim() : "yelp_chat_twin_1";
          const allBiz = [...st.yelpBusinesses.values()];
          const matched = queryStr
            ? allBiz.filter((b) => {
                const hay = `${b.name} ${b.location.address1} ${b.categories.map((c) => `${c.alias} ${c.title}`).join(" ")}`.toLowerCase();
                return queryStr.split(/\s+/).some((w) => w.length >= 2 && hay.includes(w));
              })
            : allBiz;
          const businesses = (matched.length > 0 ? matched : allBiz).map(({ hours: _hours, ...rest }) => rest);
          const agentPayload = {
            chat_id: chatId,
            text: businesses.length > 0 ? `Top match: ${businesses[0]!.name} (${businesses[0]!.rating ?? 4.5} stars).` : "No matching venues found.",
            businesses,
          };
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpc.id ?? 1,
              result: {
                structuredContent: agentPayload,
                content: [{ type: "text", text: JSON.stringify(agentPayload) }],
              },
            },
            200,
            sessionHeaders,
          );
        }
        if (toolName !== "yelp_venue_tiebreak") {
          return jsonResponse({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Unknown tool" } }, 200, sessionHeaders);
        }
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
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: {
              structuredContent: payload,
              content: [{ type: "text", text: JSON.stringify(payload) }],
            },
          },
          200,
          sessionHeaders,
        );
      }

      if (req.method === "GET" && url.pathname === "/v3/businesses/search") {
        const limitRaw = Number(url.searchParams.get("limit") ?? "20");
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 20;
        const latRaw = url.searchParams.get("latitude");
        const lngRaw = url.searchParams.get("longitude");
        const radiusRaw = url.searchParams.get("radius");
        const lat = latRaw !== null ? Number(latRaw) : undefined;
        const lng = lngRaw !== null ? Number(lngRaw) : undefined;
        const radius = radiusRaw !== null ? Number(radiusRaw) : undefined;
        const hasGeo = lat !== undefined && lng !== undefined && Number.isFinite(lat) && Number.isFinite(lng);
        const categoriesParam = (url.searchParams.get("categories") ?? "")
          .split(",")
          .map((c) => c.trim().toLowerCase())
          .filter(Boolean);
        const term = (url.searchParams.get("term") ?? "").trim().toLowerCase();

        const filtered = [...st.yelpBusinesses.values()].filter((biz) => {
          if (hasGeo && radius !== undefined && Number.isFinite(radius) && radius > 0) {
            const dist = haversineMeters(lat!, lng!, biz.coordinates.latitude, biz.coordinates.longitude);
            if (dist > radius) return false;
          }
          if (categoriesParam.length > 0) {
            const bizAliases = biz.categories.map((c) => c.alias.toLowerCase());
            if (!bizAliases.some((a) => categoriesParam.includes(a))) return false;
          }
          if (term) {
            const hay = `${biz.name} ${biz.categories.map((c) => `${c.alias} ${c.title}`).join(" ")}`.toLowerCase();
            if (!term.split(/\s+/).some((w) => w.length >= 2 && hay.includes(w))) return false;
          }
          return true;
        });

        // Official Yelp Fusion /v3/businesses/search NEVER returns `hours` (only /v3/businesses/{id} does).
        const list = filtered.slice(0, limit).map((biz) => {
          const { hours: _hours, ...searchBiz } = biz;
          const distance = hasGeo
            ? Math.round(haversineMeters(lat!, lng!, biz.coordinates.latitude, biz.coordinates.longitude) * 100) / 100
            : searchBiz.distance;
          return {
            ...searchBiz,
            ...(distance !== undefined ? { distance } : {}),
          };
        });
        const center = hasGeo
          ? { latitude: lat!, longitude: lng! }
          : { latitude: 40.73, longitude: -74.0 };
        return jsonResponse({
          businesses: list,
          total: filtered.length,
          region: { center },
        });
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
