import { createHmac } from "node:crypto";
import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export type LumaGuestStatus = "approved" | "session" | "pending_approval" | "invited" | "declined" | "waitlist";
export type LumaWebhookSignatureFormat = "provider" | "sha256";

export interface LumaStoredEvent {
  id: string;
  api_id: string;
  url: string;
  name: string;
  description?: string;
  calendar_api_id?: string;
  geo_address_info?: {
    city?: string;
    city_state?: string;
    full_address?: string;
  };
  start_at: string;
  end_at: string;
  timezone: string;
  payload: Record<string, unknown>;
  createdAtMs: number;
}

export interface LumaStoredGuest {
  id: string;
  event_id: string;
  approval_status: LumaGuestStatus;
  phone_number: string | null;
  user_first_name: string;
  user_name: string;
  registration_answers: Array<{
    question_id: string;
    question_type: "text";
    label?: string;
    value: string;
    answer?: string;
  }>;
}

export interface LumaTwinOptions {
  apiKey?: string;
  webhookSecret?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface LumaTwin {
  readonly server: TwinServer;
  readonly apiKey: string;
  readonly webhookSecret: string;
  readonly baseUrl: string;
  readonly events: Map<string, LumaStoredEvent>;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  addCalendarEvent(event: Omit<LumaStoredEvent, "payload" | "createdAtMs"> & { payload?: Record<string, unknown>; createdAtMs?: number }): LumaStoredEvent;
  registerGuest(guest: LumaStoredGuest): LumaStoredGuest;
  getGuest(eventId: string, guestId: string): LumaStoredGuest | undefined;
  /** Build a signed Luma webhook supporting BOTH `t=...,v1=...` provider format and `sha256=...` format. */
  buildWebhook(opts: {
    type: string;
    data: Record<string, unknown>;
    format?: LumaWebhookSignatureFormat;
    timestampSec?: number;
    secret?: string;
  }): { rawBody: string; signatureHeader: string; timestampHeader: string; headers: Record<string, string> };
  emitWebhook(
    targetUrl: string,
    opts: {
      type: string;
      data: Record<string, unknown>;
      format?: LumaWebhookSignatureFormat;
      timestampSec?: number;
      secret?: string;
      fetchImpl?: typeof fetch;
    },
  ): Promise<Response>;
  reset(): void;
  stop(): Promise<void>;
}

const hmacHex = (secret: string, data: string): string =>
  createHmac("sha256", secret).update(data).digest("hex");

export async function createLumaTwin(opts: LumaTwinOptions = {}): Promise<LumaTwin> {
  const clock = opts.clock ?? new SimClock();
  const apiKey = opts.apiKey ?? "twin-luma-api-key";
  const webhookSecret = opts.webhookSecret ?? "twin-luma-webhook-secret-32bytes";

  interface LumaState {
    events: Map<string, LumaStoredEvent>;
    guests: Map<string, LumaStoredGuest>;
    idempotency: Map<string, { bodyText: string; response: Record<string, unknown> }>;
    cancelTokens: Map<string, { eventId: string; expiresAtMs: number }>;
    cancelledEventIds: Set<string>;
    eventSeq: number;
  }

  const seedCalendarEventsInto = (target: Map<string, LumaStoredEvent>) => {
    const start1 = new Date(clock.now() + 2 * 86_400_000).toISOString();
    const end1 = new Date(clock.now() + 2 * 86_400_000 + 7_200_000).toISOString();
    const start2 = new Date(clock.now() + 3 * 86_400_000).toISOString();
    const end2 = new Date(clock.now() + 3 * 86_400_000 + 7_200_000).toISOString();
    const defaults: LumaStoredEvent[] = [
      {
        id: "evt_luma_cal_nyc_1",
        api_id: "evt_luma_cal_nyc_1",
        url: "https://lu.ma/twin-nyc-coffee-salon",
        name: "NYC Indie Bookstore & Coffee Salon",
        description: "Casual neighborhood coffee and book exchange in Greenwich Village.",
        calendar_api_id: "cal-nyc-default",
        geo_address_info: {
          city: "New York",
          city_state: "New York, NY",
          full_address: "112 MacDougal St, New York, NY 10012",
        },
        start_at: start1,
        end_at: end1,
        timezone: "America/New_York",
        payload: {},
        createdAtMs: clock.now(),
      },
      {
        id: "evt_luma_cal_sf_1",
        api_id: "evt_luma_cal_sf_1",
        url: "https://lu.ma/twin-sf-mission-walk",
        name: "San Francisco Mission Coffee & Walk",
        description: "Morning espresso meetup and Dolores Park walk for locals.",
        calendar_api_id: "cal-sf-default",
        geo_address_info: {
          city: "San Francisco",
          city_state: "San Francisco, CA",
          full_address: "600 Guerrero St, San Francisco, CA 94110",
        },
        start_at: start2,
        end_at: end2,
        timezone: "America/Los_Angeles",
        payload: {},
        createdAtMs: clock.now(),
      },
    ];
    for (const ev of defaults) target.set(ev.id, ev);
  };

  const makeState = (): LumaState => {
    const events = new Map<string, LumaStoredEvent>();
    seedCalendarEventsInto(events);
    return {
      events,
      guests: new Map(),
      idempotency: new Map(),
      cancelTokens: new Map(),
      cancelledEventIds: new Set(),
      eventSeq: 1,
    };
  };

  const store = new NamespaceStore<LumaState>(makeState, (st) => {
    st.events.clear();
    st.guests.clear();
    st.idempotency.clear();
    st.cancelTokens.clear();
    st.cancelledEventIds.clear();
    st.eventSeq = 1;
    seedCalendarEventsInto(st.events);
  });

  const guestKey = (eventId: string, guestId: string) => `${eventId}::${guestId}`;

  let server!: TwinServer;
  server = await createTwinServer({
    service: "luma",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "luma",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        events: st.events.size,
        guests: st.guests.size,
        idempotencyKeys: st.idempotency.size,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      const key = req.headers.get("x-luma-api-key") ?? "";
      if (key !== apiKey) {
        return jsonResponse({ message: "Invalid or missing x-luma-api-key" }, 401);
      }

      if (req.method === "POST" && url.pathname === "/v1/events/create") {
        const idemKey = req.headers.get("idempotency-key")?.trim();
        if (idemKey) {
          const prior = st.idempotency.get(idemKey);
          if (prior) {
            if (prior.bodyText !== bodyText) {
              return jsonResponse({ message: "Idempotency key conflict" }, 409);
            }
            return jsonResponse(prior.response, 200);
          }
        }

        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ message: "Invalid JSON body" }, 400);
        }

        const name = typeof payload.name === "string" ? payload.name.trim() : "";
        if (!name) {
          return jsonResponse({ message: "name is required" }, 400);
        }

        const id = `evt_luma_twin_${st.eventSeq++}`;
        const eventUrl = `https://lu.ma/${id}`;
        const rawGeo =
          (payload.geo_address_info && typeof payload.geo_address_info === "object"
            ? (payload.geo_address_info as Record<string, unknown>)
            : payload.geo_address_json && typeof payload.geo_address_json === "object"
              ? (payload.geo_address_json as Record<string, unknown>)
              : undefined);
        const geoAddressInfo = rawGeo
          ? {
              ...(typeof rawGeo.city === "string" ? { city: rawGeo.city } : {}),
              ...(typeof rawGeo.city_state === "string" ? { city_state: rawGeo.city_state } : {}),
              ...(typeof rawGeo.full_address === "string"
                ? { full_address: rawGeo.full_address }
                : typeof rawGeo.address === "string"
                  ? { full_address: rawGeo.address }
                  : {}),
            }
          : undefined;
        const stored: LumaStoredEvent = {
          id,
          api_id: id,
          url: eventUrl,
          name,
          ...(typeof payload.description === "string" ? { description: payload.description } : {}),
          ...(typeof payload.calendar_api_id === "string" ? { calendar_api_id: payload.calendar_api_id } : {}),
          ...(geoAddressInfo ? { geo_address_info: geoAddressInfo } : {}),
          start_at: typeof payload.start_at === "string" ? payload.start_at : new Date(clock.now()).toISOString(),
          end_at: typeof payload.end_at === "string" ? payload.end_at : new Date(clock.now() + 7200_000).toISOString(),
          timezone: typeof payload.timezone === "string" ? payload.timezone : "America/New_York",
          payload,
          createdAtMs: clock.now(),
        };
        st.events.set(id, stored);

        const responseBody = {
          id: stored.id,
          api_id: stored.api_id,
          url: stored.url,
          event: {
            id: stored.id,
            api_id: stored.api_id,
            url: stored.url,
            name: stored.name,
            start_at: stored.start_at,
            end_at: stored.end_at,
            timezone: stored.timezone,
          },
        };
        if (idemKey) {
          st.idempotency.set(idemKey, { bodyText, response: responseBody });
        }
        return jsonResponse(responseBody, 200);
      }

      if (req.method === "POST" && url.pathname === "/v1/events/guests/update-status") {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ message: "Invalid JSON body" }, 400);
        }
        const eventId = typeof payload.event_id === "string" ? payload.event_id : "";
        const guestId = typeof payload.guest_id === "string" ? payload.guest_id : "";
        const status = typeof payload.status === "string" ? (payload.status as LumaGuestStatus) : undefined;
        if (!eventId || !guestId || !status) {
          return jsonResponse({ message: "event_id, guest_id, and status are required" }, 400);
        }
        const existing = st.guests.get(guestKey(eventId, guestId));
        if (!existing) {
          return jsonResponse({ message: "Guest not found" }, 404);
        }
        existing.approval_status = status;
        return jsonResponse({
          ok: true,
          event_id: eventId,
          guest_id: guestId,
          approval_status: existing.approval_status,
        });
      }

      if (req.method === "GET" && url.pathname === "/v1/events/guests/get") {
        const eventId = url.searchParams.get("event_id") ?? "";
        const guestId = url.searchParams.get("id") ?? "";
        const guest = st.guests.get(guestKey(eventId, guestId));
        if (!guest) {
          return jsonResponse({ message: "Guest not found" }, 404);
        }
        return jsonResponse({
          guest: {
            id: guest.id,
            api_id: guest.id,
            event_id: guest.event_id,
            status: guest.approval_status,
            approval_status: guest.approval_status,
            phone_number: guest.phone_number,
            user_first_name: guest.user_first_name,
            user_name: guest.user_name,
            name: guest.user_name,
            registration_answers: guest.registration_answers,
            custom_answers: guest.registration_answers,
          },
        });
      }

      if (req.method === "POST" && url.pathname === "/v1/events/cancel/request") {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ message: "Invalid JSON body" }, 400);
        }
        const eventId =
          (typeof payload.event_id === "string" && payload.event_id.trim()) ||
          (typeof payload.event_api_id === "string" && payload.event_api_id.trim()) ||
          "";
        if (!eventId) {
          return jsonResponse({ message: "event_id is required" }, 400);
        }
        if (!st.events.has(eventId)) {
          return jsonResponse({ message: "Event not found" }, 404);
        }
        const token = `luma_cancel_tok_${eventId}_${st.eventSeq++}`;
        const expiresAtMs = clock.now() + 15 * 60_000;
        st.cancelTokens.set(token, { eventId, expiresAtMs });
        return jsonResponse({
          ok: true,
          event_id: eventId,
          cancellation_token: token,
          expires_at: new Date(expiresAtMs).toISOString(),
        });
      }

      if (req.method === "POST" && url.pathname === "/v1/events/cancel") {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ message: "Invalid JSON body" }, 400);
        }
        const eventId =
          (typeof payload.event_id === "string" && payload.event_id.trim()) ||
          (typeof payload.event_api_id === "string" && payload.event_api_id.trim()) ||
          "";
        const cancellationToken =
          typeof payload.cancellation_token === "string" ? payload.cancellation_token.trim() : "";
        if (!eventId || !cancellationToken) {
          return jsonResponse({ message: "event_id and cancellation_token are required" }, 400);
        }
        if (!st.events.has(eventId)) {
          return jsonResponse({ message: "Event not found" }, 404);
        }
        const pending = st.cancelTokens.get(cancellationToken);
        if (!pending || pending.eventId !== eventId || clock.now() > pending.expiresAtMs) {
          return jsonResponse({ message: "Invalid or expired cancellation_token" }, 400);
        }
        st.cancelTokens.delete(cancellationToken);
        st.cancelledEventIds.add(eventId);
        return jsonResponse({
          ok: true,
          event_id: eventId,
          api_id: eventId,
          status: "cancelled",
          should_refund: Boolean(payload.should_refund),
        });
      }

      if (
        req.method === "GET" &&
        (url.pathname === "/v1/calendars/events/list" ||
          url.pathname === "/v1/organizations/events/list" ||
          url.pathname === "/v1/calendar/list-events")
      ) {
        const calId = url.searchParams.get("calendar_api_id")?.trim() || undefined;
        const limitRaw = Number(url.searchParams.get("pagination_limit") ?? "20");
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 20;
        const matched = [...st.events.values()].filter(
          (ev) => !st.cancelledEventIds.has(ev.id) && (!calId || ev.calendar_api_id === calId),
        );
        const page = matched.slice(0, limit);
        return jsonResponse({
          entries: page.map((ev) => ({
            api_id: ev.api_id,
            event: {
              api_id: ev.api_id,
              id: ev.id,
              name: ev.name,
              url: ev.url,
              description: ev.description ?? "",
              start_at: ev.start_at,
              end_at: ev.end_at,
              timezone: ev.timezone,
              ...(ev.calendar_api_id ? { calendar_api_id: ev.calendar_api_id } : {}),
              ...(ev.geo_address_info ? { geo_address_info: ev.geo_address_info } : {}),
            },
          })),
          has_more: matched.length > page.length,
        });
      }

      return jsonResponse({ message: `Unknown Luma route: ${req.method} ${url.pathname}` }, 404);
    },
  });

  const buildWebhook: LumaTwin["buildWebhook"] = ({
    type,
    data,
    format = "provider",
    timestampSec = Math.floor(clock.now() / 1000),
    secret = webhookSecret,
  }) => {
    const rawBody = JSON.stringify({
      type,
      created_at: new Date(timestampSec * 1000).toISOString(),
      data,
    });
    const signatureHeader =
      format === "provider"
        ? `t=${timestampSec},v1=${hmacHex(secret, `${timestampSec}.${rawBody}`)}`
        : `sha256=${hmacHex(secret, rawBody)}`;
    const timestampHeader = String(timestampSec);
    return {
      rawBody,
      signatureHeader,
      timestampHeader,
      headers: {
        "content-type": "application/json",
        ...(format === "provider"
          ? {
              "webhook-signature": signatureHeader,
              "webhook-timestamp": timestampHeader,
            }
          : {}),
        "x-luma-signature": signatureHeader,
        "x-luma-timestamp": timestampHeader,
      },
    };
  };

  return {
    server,
    apiKey,
    webhookSecret,
    baseUrl: server.origin,
    events: store.defaultState.events,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    addCalendarEvent(event) {
      const stored: LumaStoredEvent = structuredClone({
        ...event,
        payload: event.payload ?? {},
        createdAtMs: event.createdAtMs ?? clock.now(),
      });
      store.defaultState.events.set(stored.id, stored);
      return stored;
    },
    registerGuest(guest) {
      const copy = structuredClone(guest);
      store.defaultState.guests.set(guestKey(copy.event_id, copy.id), copy);
      return copy;
    },
    getGuest(eventId, guestId) {
      return store.defaultState.guests.get(guestKey(eventId, guestId));
    },
    buildWebhook,
    async emitWebhook(targetUrl, emitOpts) {
      const built = buildWebhook(emitOpts);
      const fetchFn = emitOpts.fetchImpl ?? fetch;
      return fetchFn(targetUrl, {
        method: "POST",
        headers: built.headers,
        body: built.rawBody,
      });
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
