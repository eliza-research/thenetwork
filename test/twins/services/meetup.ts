import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export type MeetupEventStatus = "PUBLISHED" | "CANCELLED" | "AUTOSCHED_CANCELLED" | "CANCELLED_PERM";
export type MeetupRsvpStatus = "YES" | "ATTENDING" | "WAITLIST" | "NO" | "NOT_ATTENDING";

export interface MeetupStoredRsvp {
  id: string;
  status: MeetupRsvpStatus;
  updated: string;
  member: { id: string; name: string };
  answerText?: string | null;
}

export interface MeetupStoredEvent {
  id: string;
  groupUrlname: string;
  title: string;
  eventUrl: string;
  status: MeetupEventStatus;
  maxTickets: number;
  rsvps: MeetupStoredRsvp[];
}

export interface MeetupGraphqlError {
  message: string;
  extensions?: Record<string, unknown>;
}

export interface MeetupTwinOptions {
  oauthAccessToken?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface MeetupTwin {
  readonly server: TwinServer;
  readonly oauthAccessToken: string;
  readonly graphqlUrl: string;
  readonly events: Map<string, MeetupStoredEvent>;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Seed or mutate an event's status (e.g. CANCELLED, AUTOSCHED_CANCELLED, CANCELLED_PERM). */
  setEventStatus(eventId: string, status: MeetupEventStatus): void;
  /** Add an RSVP with official `answer { text }` schema to an event. */
  addRsvp(eventId: string, rsvp: MeetupStoredRsvp): void;
  /** Inject top-level GraphQL `errors[]` for the next N requests. */
  setNextGraphqlErrors(errors: MeetupGraphqlError[], times?: number): void;
  /** Inject mutation-level `createEvent.errors[]` for the next N createEvent calls. */
  setNextCreateEventErrors(errors: Array<{ code: string; message: string; field?: string }>, times?: number): void;
  reset(): void;
  stop(): Promise<void>;
}

export async function createMeetupTwin(opts: MeetupTwinOptions = {}): Promise<MeetupTwin> {
  const clock = opts.clock ?? new SimClock();
  const oauthAccessToken = opts.oauthAccessToken ?? "twin-meetup-oauth-access-token";

  interface MeetupState {
    events: Map<string, MeetupStoredEvent>;
    eventSeq: number;
    nextTopErrors: { errors: MeetupGraphqlError[]; remaining: number } | undefined;
    nextCreateErrors: { errors: Array<{ code: string; message: string; field?: string }>; remaining: number } | undefined;
  }

  const store = new NamespaceStore<MeetupState>(
    () => ({
      events: new Map(),
      eventSeq: 1,
      nextTopErrors: undefined,
      nextCreateErrors: undefined,
    }),
    (st) => {
      st.events.clear();
      st.eventSeq = 1;
      st.nextTopErrors = undefined;
      st.nextCreateErrors = undefined;
    },
  );

  let server!: TwinServer;
  server = await createTwinServer({
    service: "meetup",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "meetup",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        events: st.events.size,
        rsvps: [...st.events.values()].reduce((sum, ev) => sum + ev.rsvps.length, 0),
        pendingGraphqlErrors: st.nextTopErrors?.remaining ?? 0,
        pendingCreateEventErrors: st.nextCreateErrors?.remaining ?? 0,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      if (req.method !== "POST" || url.pathname !== "/gql-ext") {
        return jsonResponse({ errors: [{ message: `Unknown Meetup path: ${req.method} ${url.pathname}` }] }, 404);
      }

      const auth = req.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${oauthAccessToken}`) {
        return jsonResponse(
          { errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }] },
          401,
        );
      }

      let body: { query?: unknown; variables?: Record<string, unknown> };
      try {
        body = JSON.parse(bodyText) as { query?: unknown; variables?: Record<string, unknown> };
      } catch {
        return jsonResponse({ errors: [{ message: "Malformed GraphQL JSON payload" }] }, 400);
      }

      if (st.nextTopErrors && st.nextTopErrors.remaining > 0) {
        const errs = st.nextTopErrors.errors;
        st.nextTopErrors.remaining--;
        if (st.nextTopErrors.remaining <= 0) st.nextTopErrors = undefined;
        return jsonResponse({ data: null, errors: errs }, 200);
      }

      const query = typeof body.query === "string" ? body.query : "";
      const variables = (body.variables && typeof body.variables === "object" ? body.variables : {}) as Record<string, unknown>;

      if (query.includes("CreateImpromptuEvent") || query.includes("createEvent")) {
        if (st.nextCreateErrors && st.nextCreateErrors.remaining > 0) {
          const errs = st.nextCreateErrors.errors;
          st.nextCreateErrors.remaining--;
          if (st.nextCreateErrors.remaining <= 0) st.nextCreateErrors = undefined;
          return jsonResponse({ data: { createEvent: { event: null, errors: errs } } }, 200);
        }

        const input = (variables.input && typeof variables.input === "object" ? variables.input : {}) as Record<string, unknown>;
        const groupUrlname = typeof input.groupUrlname === "string" ? input.groupUrlname : "twin-group";
        const title = typeof input.title === "string" ? input.title : "Untitled Event";
        const rsvpSettings = (input.rsvpSettings && typeof input.rsvpSettings === "object"
          ? input.rsvpSettings
          : {}) as Record<string, unknown>;
        const maxTickets = typeof rsvpSettings.rsvpLimit === "number" ? rsvpSettings.rsvpLimit : 10;

        const id = `meetup_twin_${st.eventSeq++}`;
        const eventUrl = `https://www.meetup.com/${encodeURIComponent(groupUrlname)}/events/${id}/`;
        const stored: MeetupStoredEvent = {
          id,
          groupUrlname,
          title,
          eventUrl,
          status: "PUBLISHED",
          maxTickets,
          rsvps: [],
        };
        st.events.set(id, stored);

        return jsonResponse({
          data: {
            createEvent: {
              event: {
                id: stored.id,
                title: stored.title,
                eventUrl: stored.eventUrl,
                status: stored.status,
                maxTickets: stored.maxTickets,
              },
              errors: [],
            },
          },
        });
      }

      if (query.includes("cancelEvent") || query.includes("CancelImpromptuEvent")) {
        const input = (variables.input && typeof variables.input === "object" ? variables.input : {}) as Record<string, unknown>;
        const eventId =
          (typeof input.eventId === "string" && input.eventId.trim()) ||
          (typeof input.id === "string" && input.id.trim()) ||
          (typeof variables.eventId === "string" && variables.eventId.trim()) ||
          "";
        const stored = eventId ? st.events.get(eventId) : undefined;
        if (!stored) {
          return jsonResponse({
            data: {
              cancelEvent: {
                event: null,
                errors: [{ code: "NOT_FOUND", message: "Event not found" }],
              },
            },
          });
        }
        stored.status = "CANCELLED";
        return jsonResponse({
          data: {
            cancelEvent: {
              event: {
                id: stored.id,
                title: stored.title,
                eventUrl: stored.eventUrl,
                status: stored.status,
              },
              errors: [],
            },
          },
        });
      }

      if (query.includes("SearchPublicEvents") || query.includes("keywordSearch") || query.includes("eventSearch")) {
        const isEventSearch = query.includes("eventSearch") && !query.includes("keywordSearch");
        const firstRaw = typeof variables.first === "number" ? variables.first : 10;
        const first = Number.isFinite(firstRaw) && firstRaw > 0 ? Math.min(50, Math.floor(firstRaw)) : 10;
        const filterObj =
          variables.filter && typeof variables.filter === "object" && !Array.isArray(variables.filter)
            ? (variables.filter as Record<string, unknown>)
            : undefined;
        const searchStr = (
          typeof variables.query === "string"
            ? variables.query
            : typeof filterObj?.query === "string"
              ? filterObj.query
              : ""
        ).toLowerCase();
        const seededSearch = [
          {
            id: "meetup_pub_nyc_1",
            title: "NYC Bouldering & Coffee Social",
            eventUrl: "https://www.meetup.com/nyc-friends/events/meetup_pub_nyc_1/",
            dateTime: new Date(clock.now() + 2 * 86_400_000).toISOString(),
            description: "Adult weekend coffee and bouldering meetup in New York City.",
            venue: { name: "Twin Roasters Coffee", city: "New York" },
            rsvps: { totalCount: 18 },
          },
          {
            id: "meetup_pub_sf_1",
            title: "San Francisco Golden Gate Park Walk",
            eventUrl: "https://www.meetup.com/sf-friends/events/meetup_pub_sf_1/",
            dateTime: new Date(clock.now() + 3 * 86_400_000).toISOString(),
            description: "Casual weekend park walk and espresso meetup in San Francisco.",
            venue: { name: "Duboce Park Cafe", city: "San Francisco" },
            rsvps: { totalCount: 14 },
          },
        ];
        const allItems = [
          ...[...st.events.values()]
            .filter((ev) => ev.status === "PUBLISHED")
            .map((ev) => ({
              id: ev.id,
              title: ev.title,
              eventUrl: ev.eventUrl,
              dateTime: new Date(clock.now() + 2 * 86_400_000).toISOString(),
              description: `Meetup event in ${ev.groupUrlname}`,
              venue: { name: ev.groupUrlname, city: "New York" },
              rsvps: { totalCount: ev.rsvps.length },
            })),
          ...seededSearch,
        ];
        const filtered = searchStr
          ? allItems.filter((item) => {
              const hay = `${item.title} ${item.description} ${item.venue.city} ${item.venue.name}`.toLowerCase();
              return searchStr.split(/\s+/).some((w) => w.length >= 2 && hay.includes(w));
            })
          : allItems;
        const selected = (filtered.length > 0 ? filtered : allItems).slice(0, first);
        if (isEventSearch) {
          return jsonResponse({
            data: {
              eventSearch: {
                edges: selected.map((item) => ({ node: item })),
              },
            },
          });
        }
        return jsonResponse({
          data: {
            keywordSearch: {
              edges: selected.map((item) => ({ node: { result: item } })),
            },
          },
        });
      }

      if (query.includes("PollEventRsvps") || query.includes("rsvps")) {
        const eventId = typeof variables.eventId === "string" ? variables.eventId : "";
        const stored = st.events.get(eventId);
        if (!stored) {
          return jsonResponse({ data: { event: null } });
        }
        const projectionVar = typeof variables.projection === "string" ? variables.projection : undefined;
        const nodeIdx = query.indexOf("node");
        const nodeSlice = nodeIdx >= 0 ? query.slice(nodeIdx) : "";
        const hasMemberInQuery = /\bmember\s*\{/.test(nodeSlice);
        const nodeWithoutNested = nodeSlice.replace(/\bmember\s*\{[\s\S]*?\}/g, "").replace(/\banswer\s*\{[\s\S]*?\}/g, "");
        const hasIdInQuery = /\bid\b/.test(nodeWithoutNested);
        const isStatusOnly =
          projectionVar === "status_only" ||
          projectionVar === "screening" ||
          (projectionVar !== "full" && nodeIdx >= 0 && !hasMemberInQuery && !hasIdInQuery);
        const includeId = !isStatusOnly && (projectionVar === "full" || hasIdInQuery || nodeIdx < 0);
        const includeMember = !isStatusOnly && (projectionVar === "full" || hasMemberInQuery || nodeIdx < 0);

        return jsonResponse({
          data: {
            event: {
              id: stored.id,
              status: stored.status,
              rsvps: {
                edges: stored.rsvps.map((r) => ({
                  node: {
                    ...(includeId ? { id: r.id } : {}),
                    status: r.status,
                    updated: r.updated,
                    ...(includeMember
                      ? {
                          member: {
                            id: r.member.id,
                            name: r.member.name,
                          },
                        }
                      : {}),
                    answer: r.answerText !== undefined && r.answerText !== null ? { text: r.answerText } : null,
                  },
                })),
              },
            },
          },
        });
      }

      return jsonResponse({ errors: [{ message: "Unsupported GraphQL operation" }] }, 400);
    },
  });

  return {
    server,
    oauthAccessToken,
    graphqlUrl: `${server.origin}/gql-ext`,
    events: store.defaultState.events,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    setEventStatus(eventId, status) {
      const ev = store.defaultState.events.get(eventId);
      if (!ev) throw new Error(`Unknown Meetup event: ${eventId}`);
      ev.status = status;
    },
    addRsvp(eventId, rsvp) {
      const ev = store.defaultState.events.get(eventId);
      if (!ev) throw new Error(`Unknown Meetup event: ${eventId}`);
      ev.rsvps.push(structuredClone(rsvp));
    },
    setNextGraphqlErrors(errors, times = 1) {
      store.defaultState.nextTopErrors = { errors: structuredClone(errors), remaining: times };
    },
    setNextCreateEventErrors(errors, times = 1) {
      store.defaultState.nextCreateErrors = { errors: structuredClone(errors), remaining: times };
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
