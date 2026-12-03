import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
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

  const events = new Map<string, MeetupStoredEvent>();
  let eventSeq = 1;
  let nextTopErrors: { errors: MeetupGraphqlError[]; remaining: number } | undefined;
  let nextCreateErrors: { errors: Array<{ code: string; message: string; field?: string }>; remaining: number } | undefined;

  const server = await createTwinServer({
    service: "meetup",
    clock,
    traffic: opts.traffic,
    handler: async ({ req, url, bodyText }) => {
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

      if (nextTopErrors && nextTopErrors.remaining > 0) {
        const errs = nextTopErrors.errors;
        nextTopErrors.remaining--;
        if (nextTopErrors.remaining <= 0) nextTopErrors = undefined;
        return jsonResponse({ data: null, errors: errs }, 200);
      }

      const query = typeof body.query === "string" ? body.query : "";
      const variables = (body.variables && typeof body.variables === "object" ? body.variables : {}) as Record<string, unknown>;

      // Mutation: CreateImpromptuEvent
      if (query.includes("CreateImpromptuEvent") || query.includes("createEvent")) {
        if (nextCreateErrors && nextCreateErrors.remaining > 0) {
          const errs = nextCreateErrors.errors;
          nextCreateErrors.remaining--;
          if (nextCreateErrors.remaining <= 0) nextCreateErrors = undefined;
          return jsonResponse({ data: { createEvent: { event: null, errors: errs } } }, 200);
        }

        const input = (variables.input && typeof variables.input === "object" ? variables.input : {}) as Record<string, unknown>;
        const groupUrlname = typeof input.groupUrlname === "string" ? input.groupUrlname : "twin-group";
        const title = typeof input.title === "string" ? input.title : "Untitled Event";
        const rsvpSettings = (input.rsvpSettings && typeof input.rsvpSettings === "object"
          ? input.rsvpSettings
          : {}) as Record<string, unknown>;
        const maxTickets = typeof rsvpSettings.rsvpLimit === "number" ? rsvpSettings.rsvpLimit : 10;

        const id = `meetup_twin_${eventSeq++}`;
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
        events.set(id, stored);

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

      // Query: PollEventRsvps
      if (query.includes("PollEventRsvps") || query.includes("rsvps")) {
        const eventId = typeof variables.eventId === "string" ? variables.eventId : "";
        const stored = events.get(eventId);
        if (!stored) {
          return jsonResponse({ data: { event: null } });
        }
        return jsonResponse({
          data: {
            event: {
              id: stored.id,
              status: stored.status,
              rsvps: {
                edges: stored.rsvps.map((r) => ({
                  node: {
                    id: r.id,
                    status: r.status,
                    updated: r.updated,
                    member: {
                      id: r.member.id,
                      name: r.member.name,
                    },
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
    events,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    setEventStatus(eventId, status) {
      const ev = events.get(eventId);
      if (!ev) throw new Error(`Unknown Meetup event: ${eventId}`);
      ev.status = status;
    },
    addRsvp(eventId, rsvp) {
      const ev = events.get(eventId);
      if (!ev) throw new Error(`Unknown Meetup event: ${eventId}`);
      ev.rsvps.push(structuredClone(rsvp));
    },
    setNextGraphqlErrors(errors, times = 1) {
      nextTopErrors = { errors: structuredClone(errors), remaining: times };
    },
    setNextCreateEventErrors(errors, times = 1) {
      nextCreateErrors = { errors: structuredClone(errors), remaining: times };
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      events.clear();
      eventSeq = 1;
      nextTopErrors = undefined;
      nextCreateErrors = undefined;
    },
    stop: () => server.stop(),
  };
}
