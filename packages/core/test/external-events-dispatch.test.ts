import { describe, expect, test } from "vitest";
import {
  buildLumaCreateEventRequest,
  buildLumaUpdateGuestStatusRequest,
  buildMeetupCreateEventRequest,
  dispatchLumaCancelEvent,
  dispatchLumaCreateEvent,
  dispatchLumaUpdateGuestStatus,
  dispatchMeetupCancelEvent,
  dispatchMeetupCreateEvent,
  dispatchMeetupPollRsvps,
  executeExternalEventRequest,
  LUMA_API_BASE,
  LUMA_CANCEL_EVENT_REQUEST_URL,
  LUMA_CANCEL_EVENT_URL,
  LUMA_CREATE_EVENT_URL,
  LUMA_UPDATE_GUEST_STATUS_URL,
  MEETUP_GRAPHQL_ENDPOINT,
  meetupOAuthConfigFromEnv,
  type ExternalEventDraft,
} from "../src/externalEvents.ts";

const VALID_DRAFT: ExternalEventDraft = {
  id: "ev_ext_1",
  city: "nyc",
  platform: "luma",
  source: "official_api",
  title: "East Village Board Games",
  interest: "board games",
  description: "Low-key casual tabletop evening for local players.",
  venueName: "Hex & Co",
  venueAddress: "801 Broadway, New York, NY",
  arrivalLandmark: "Back communal table near the window",
  isPublicVenue: true,
  venueWalkInCapacity: 14,
  startIso: "2026-12-05T19:00:00-05:00",
  endIso: "2026-12-05T21:00:00-05:00",
  timezone: "America/New_York",
  anchorFirstName: "Maya",
  confirmedNetworkAnchors: 1,
  confirmedNetworkTotal: 3,
  targetRoomSize: 8,
  reviewApproved: true,
  allParticipantsAdult: true,
  hideGuestList: true,
  approvalRequired: true,
  externalCrowdDisclosed: true,
};

describe("externalEvents outbound executor and Luma/Meetup dispatchers", () => {
  test("canonical Luma endpoints use public-api.luma.com/v1/events/*", () => {
    expect(LUMA_CREATE_EVENT_URL).toBe(`${LUMA_API_BASE}/v1/events/create`);
    expect(LUMA_UPDATE_GUEST_STATUS_URL).toBe(`${LUMA_API_BASE}/v1/events/guests/update-status`);
    const built = buildLumaCreateEventRequest(VALID_DRAFT, "luma_key_1");
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.request.url).toBe(LUMA_CREATE_EVENT_URL);
      expect(built.request.headers["x-luma-api-key"]).toBe("luma_key_1");
      expect(built.request.body.ticket_types).toEqual([{ name: "Standard", type: "free", require_approval: true }]);
      expect(built.request.body.show_guest_list).toBe(false);
      expect(built.request.body.phone_number_requirement).toBe("required");
      expect(built.request.body.max_capacity).toBe(10);
      expect(built.request.body.geo_address_json).toEqual({ type: "manual", address: VALID_DRAFT.venueAddress });
      expect(built.request.body.location_visibility).toBe("guests-only");
      expect(built.request.body.description_md).not.toContain(VALID_DRAFT.arrivalLandmark);
      expect(built.request.body.confirmation_email_md).toContain(VALID_DRAFT.arrivalLandmark);
      expect(built.request.body.registration_questions).toEqual([
        expect.objectContaining({ id: "adult_18_plus", question_type: "text", required: true }),
        expect.objectContaining({ id: "interest_detail", question_type: "text", required: true }),
      ]);
    }
    const publicDraft = {
      ...VALID_DRAFT, description: `Meet us at ${VALID_DRAFT.venueAddress}.`,
    };
    expect(buildLumaCreateEventRequest(publicDraft, "luma_key_1")).toEqual({
      ok: false, reason: "private_location_in_public_copy",
    });
    expect(buildLumaCreateEventRequest({
      ...VALID_DRAFT, title: `Board Games — ${VALID_DRAFT.arrivalLandmark}`,
    }, "luma_key_1")).toEqual({ ok: false, reason: "private_location_in_public_copy" });

    const statusReq = buildLumaUpdateGuestStatusRequest("evt_1", "gst_1", "approved", "luma_key_1");
    expect(statusReq.url).toBe(LUMA_UPDATE_GUEST_STATUS_URL);
    const atCapacity = buildLumaCreateEventRequest({
      ...VALID_DRAFT, confirmedNetworkTotal: VALID_DRAFT.venueWalkInCapacity,
    }, "luma_key_1");
    expect(atCapacity.ok).toBe(true);
    if (atCapacity.ok) expect(atCapacity.request.body.registration_open).toBe(false);
  });

  test("Meetup rsvpLimit is the approved external cap, not the planned total", () => {
    const built = buildMeetupCreateEventRequest(
      { ...VALID_DRAFT, platform: "meetup" }, "nyc-games", "oauth_tok_1",
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.approvedExternalCap).toBe(10);
      expect(built.plannedTotal).toBe(13);
      const input = (built.request.body.variables as { input: { rsvpSettings: { rsvpLimit: number } } }).input;
      expect(input.rsvpSettings.rsvpLimit).toBe(built.approvedExternalCap);
    }
  });

  test("Meetup public description carries no exact address or arrival landmark", () => {
    const built = buildMeetupCreateEventRequest(
      { ...VALID_DRAFT, platform: "meetup" }, "nyc-games", "oauth_tok_1",
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      const { input } = built.request.body.variables as {
        input: { description: string; howToFindUs: string };
      };
      expect(input.description).not.toContain(VALID_DRAFT.venueAddress);
      expect(input.description).not.toContain(VALID_DRAFT.arrivalLandmark);
      expect(input.howToFindUs).toBe(VALID_DRAFT.arrivalLandmark);
    }
    expect(buildMeetupCreateEventRequest(
      { ...VALID_DRAFT, platform: "meetup", description: `Meet us at ${VALID_DRAFT.venueAddress}.` },
      "nyc-games", "oauth_tok_1",
    )).toEqual({ ok: false, reason: "private_location_in_public_copy" });
  });

  test("street-address fragment of the venue address stays out of Luma and Meetup public copy", () => {
    for (const draft of [
      { ...VALID_DRAFT, description: "Meet us at 801 Broadway." },
      { ...VALID_DRAFT, title: "Board Games at 801 Broadway" },
    ]) {
      expect(buildLumaCreateEventRequest(draft, "luma_key_1")).toEqual({
        ok: false, reason: "private_location_in_public_copy",
      });
      expect(buildMeetupCreateEventRequest(
        { ...draft, platform: "meetup" as const }, "nyc-games", "oauth_tok_1",
      )).toEqual({ ok: false, reason: "private_location_in_public_copy" });
    }
    const near = { ...VALID_DRAFT, description: "Near Broadway and Union Square." };
    expect(buildLumaCreateEventRequest(near, "luma_key_1").ok).toBe(true);
    expect(buildMeetupCreateEventRequest(
      { ...near, platform: "meetup" }, "nyc-games", "oauth_tok_1",
    ).ok).toBe(true);
  });

  test("name-first address: venue name may publish, street fragment and spelling variants may not", () => {
    const nameFirst = {
      ...VALID_DRAFT,
      venueName: "Blue Bottle",
      venueAddress: "Blue Bottle, 801 Broadway, New York, NY",
    };
    const named = { ...nameFirst, description: "Meet us at Blue Bottle." };
    expect(buildLumaCreateEventRequest(named, "luma_key_1").ok).toBe(true);
    expect(buildMeetupCreateEventRequest(
      { ...named, platform: "meetup" as const }, "nyc-games", "oauth_tok_1",
    ).ok).toBe(true);

    for (const draft of [
      { ...nameFirst, description: "Meet us at 801 Broadway." },
      { ...VALID_DRAFT, venueAddress: "801  Broadway, New York, NY", description: "Meet us at 801 Broadway." },
      { ...VALID_DRAFT, venueAddress: "801 Broadway Avenue, New York, NY", description: "Meet us at 801 Broadway." },
      { ...VALID_DRAFT, venueAddress: "801 Broadway Avenue, New York, NY", description: "Meet us at 801 Broadway Ave." },
      { ...VALID_DRAFT, description: "Meet us at 801  Broadway." },
      { ...VALID_DRAFT, description: "Meet us at 801 Broadway Avenue." },
    ]) {
      expect(buildLumaCreateEventRequest(draft, "luma_key_1")).toEqual({
        ok: false, reason: "private_location_in_public_copy",
      });
      expect(buildMeetupCreateEventRequest(
        { ...draft, platform: "meetup" as const }, "nyc-games", "oauth_tok_1",
      )).toEqual({ ok: false, reason: "private_location_in_public_copy" });
    }
  });

  test("executeExternalEventRequest fails closed when live network is not opted in and rejects non-https non-loopback URLs", async () => {
    const req = buildLumaUpdateGuestStatusRequest("evt_1", "gst_1", "approved", "luma_key_1");
    const blocked = await executeExternalEventRequest(req);
    expect(blocked).toEqual({ ok: false, status: 0, reason: "live_network_disabled" });

    let called = 0;
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      called += 1;
      seenRedirects.push(init?.redirect);
      return new Response("{}", { status: 200 });
    };
    const rejectedUrls = [
      "http://example.com/v1/events/create",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/v1/events/create",
      "https://127.0.0.2/v1/events/create",
      "https://[::ffff:127.0.0.1]/v1/events/create",
      "https://evil.example/v1/events/create",
      "https://public-api.luma.com:8443/v1/events/create",
      "https://user:pass@public-api.luma.com/v1/events/create",
    ];
    for (const url of rejectedUrls) {
      const badUrl = await executeExternalEventRequest(
        { ...req, url },
        { fetchImpl: mockFetch },
      );
      expect(badUrl, `expected rejection for ${url}`).toEqual({ ok: false, status: 0, reason: "invalid_request_url" });
    }
    expect(called).toBe(0);

    for (const url of [
      "https://public-api.luma.com/v1/events/create",
      "https://api.lu.ma/v1/events/create",
      "https://api.meetup.com/gql-ext",
    ]) {
      const ok = await executeExternalEventRequest({ ...req, url }, { fetchImpl: mockFetch });
      expect(ok.ok).toBe(true);
    }
    expect(seenRedirects).toEqual(["error", "error", "error"]);

    const devLoopback = await executeExternalEventRequest(
      { ...req, url: "http://127.0.0.1:45555/v1/events/create" },
      { fetchImpl: mockFetch, env: { PLATFORM_ENV: "dev" } },
    );
    expect(devLoopback.ok).toBe(true);
    expect(seenRedirects.at(-1)).toBe("error");
  });

  test("dispatchLumaCreateEvent and dispatchLumaUpdateGuestStatus execute cleanly via injectable fetch", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, method: init?.method ?? "GET", headers, body });
      if (url === LUMA_CREATE_EVENT_URL) {
        return new Response(
          JSON.stringify({ id: "evt_luma_99" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const created = await dispatchLumaCreateEvent(VALID_DRAFT, "luma_secret_key", {
      fetchImpl: mockFetch,
      idempotencyKey: "idem-luma-1",
      visibility: "private",
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.eventExternalId).toBe("evt_luma_99");
      expect(created.plannedTotal).toBe(13);
    }

    const updated = await dispatchLumaUpdateGuestStatus("evt_luma_99", "gst_7", "approved", "luma_secret_key", {
      fetchImpl: mockFetch,
    });
    expect(updated.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(LUMA_CREATE_EVENT_URL);
    expect(calls[0]?.headers["idempotency-key"]).toBe("idem-luma-1");
    expect(calls[0]?.body.max_capacity).toBe(10);
    expect(calls[0]?.body.visibility).toBe("private");
    expect(calls[1]?.url).toBe(LUMA_UPDATE_GUEST_STATUS_URL);
    expect(calls[1]?.body).toEqual({
      event_id: "evt_luma_99",
      guest_id: "gst_7",
      status: "approved",
    });
  });

  test("Luma create reports an unknown outcome until it receives a valid event ID", async () => {
    for (const data of [{}, { id: 42 }, { id: " " }]) {
      const fetchImpl = async () => Response.json(data);
      const result = await dispatchLumaCreateEvent(VALID_DRAFT, "luma_secret_key", { fetchImpl });
      expect(result).toMatchObject({ ok: false, status: 200, reason: "luma_create_outcome_unknown" });
    }
    const confirmed = await dispatchLumaCreateEvent(VALID_DRAFT, "luma_secret_key", {
      fetchImpl: async () => Response.json({ event: { api_id: "evt_legacy", url: "https://lu.ma/test" } }),
    });
    expect(confirmed).toMatchObject({ ok: true, eventExternalId: "evt_legacy", eventUrl: "https://lu.ma/test" });
  });

  test("dispatchMeetupCreateEvent and dispatchMeetupPollRsvps handle success and GraphQL errors via injectable fetch", async () => {
    const meetupDraft: ExternalEventDraft = { ...VALID_DRAFT, platform: "meetup" };
    const calls: string[] = [];
    const pollQueries: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
      if (body.query?.includes("CreateImpromptuEvent")) {
        return new Response(
          JSON.stringify({
            data: {
              createEvent: {
                event: {
                  id: "meetup_ev_42",
                  title: meetupDraft.title,
                  eventUrl: "https://www.meetup.com/nyc-games/events/meetup_ev_42/",
                  status: "PUBLISHED",
                  maxTickets: 8,
                },
                errors: [],
              },
            },
          }),
          { status: 200 },
        );
      }
      pollQueries.push(body.query ?? "");
      return new Response(
        JSON.stringify({
          data: {
            event: {
              id: "meetup_ev_42",
              status: "ACTIVE",
              rsvps: {
                edges: [
                  {
                    node: {
                      id: "rsvp_1",
                      status: "YES",
                      updated: "2026-12-01T15:00:00Z",
                      member: { id: "mem_1", name: "Alex Rivera" },
                      answer: { text: "Yes I am 28, love Catan and Wingspan" },
                    },
                  },
                  {
                    node: {
                      id: "rsvp_2",
                      status: "YES",
                      updated: "2026-12-01T15:05:00Z",
                      member: { id: "mem_2", name: "Sam Junior" },
                      answer: { text: "I'm 16 in high school, love chess" },
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 },
      );
    };

    const created = await dispatchMeetupCreateEvent(meetupDraft, "nyc-games", "oauth_tok_1", {
      fetchImpl: mockFetch,
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.eventExternalId).toBe("meetup_ev_42");
      expect(created.eventUrl).toBe("https://www.meetup.com/nyc-games/events/meetup_ev_42/");
    }

    const polled = await dispatchMeetupPollRsvps("meetup_ev_42", "oauth_tok_1", {
      fetchImpl: mockFetch,
    });
    expect(polled.ok).toBe(true);
    if (polled.ok) {
      expect(polled.poll.eventExternalId).toBe("meetup_ev_42");
      expect(polled.poll.cancelled).toBe(false);
      expect(polled.poll.rsvps).toHaveLength(2);
      expect(polled.poll.rsvps[0]?.confirmedAdult18Plus).toBe(true);
      expect(polled.poll.rsvps[0]?.answeredScreeningQuestion).toBe(true);
      expect(polled.poll.rsvps[1]?.confirmedAdult18Plus).toBe(false);
    }
    expect(pollQueries).toEqual([expect.stringMatching(/\banswer\s*\{\s*text\s*\}/)]);
    expect(pollQueries[0]).toMatch(/\bmember\s*\{\s*id\s*name\s*\}/);
    expect(calls).toEqual([MEETUP_GRAPHQL_ENDPOINT, MEETUP_GRAPHQL_ENDPOINT]);

    const gqlErrorFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ errors: [{ message: "unauthorized" }] }), { status: 200 });
    const failed = await dispatchMeetupCreateEvent(meetupDraft, "nyc-games", "bad_tok", {
      fetchImpl: gqlErrorFetch,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.reason).toBe("graphql_error");
    }
  });

  test("dispatchMeetupPollRsvps reports when the official event lookup returns null", async () => {
    const result = await dispatchMeetupPollRsvps("missing-test-event", "oauth_tok_1", {
      fetchImpl: async () => Response.json({ data: { event: null } }),
    });

    expect(result).toMatchObject({ ok: false, reason: "meetup_event_not_found", status: 200 });
  });

  test("dispatchMeetupCreateEvent reports success without an event id as a failure", async () => {
    const meetupDraft: ExternalEventDraft = { ...VALID_DRAFT, platform: "meetup" };
    const result = await dispatchMeetupCreateEvent(meetupDraft, "nyc-games", "oauth_tok_1", {
      fetchImpl: async () =>
        Response.json({ data: { createEvent: { event: { title: meetupDraft.title }, errors: [] } } }),
    });

    expect(result).toMatchObject({ ok: false, reason: "meetup_event_not_found", status: 200 });
  });

  test.each(["CANCELLED", "AUTOSCHED_CANCELLED", "CANCELLED_PERM"])(
    "dispatchMeetupPollRsvps recognizes official cancellation status %s",
    async (status) => {
      const result = await dispatchMeetupPollRsvps("meetup_ev_42", "oauth_tok_1", {
        fetchImpl: async () => Response.json({
          data: { event: { id: "meetup_ev_42", status, rsvps: { edges: [] } } },
        }),
      });

      expect(result).toMatchObject({ ok: true, poll: { cancelled: true, rsvps: [] } });
    },
  );

  test("meetupOAuthConfigFromEnv reads optional Meetup OAuth2 env variables cleanly", () => {
    expect(meetupOAuthConfigFromEnv({}).configured).toBe(false);
    const cfg = meetupOAuthConfigFromEnv({
      MEETUP_OAUTH_CLIENT_ID: "cid_1",
      MEETUP_OAUTH_CLIENT_SECRET: "csec_1",
      MEETUP_OAUTH_ACCESS_TOKEN: "tok_1",
      MEETUP_OAUTH_REFRESH_TOKEN: "rtok_1",
      MEETUP_GROUP_URLNAME: "nyc-hangouts",
    });
    expect(cfg).toEqual({
      clientId: "cid_1",
      clientSecret: "csec_1",
      accessToken: "tok_1",
      refreshToken: "rtok_1",
      groupUrlname: "nyc-hangouts",
      configured: true,
    });
  });

  test("dispatchLumaCancelEvent posts /v1/events/cancel with redirect:error, canonical host / dev loopback guard, and error handling", async () => {
    expect(await dispatchLumaCancelEvent({ apiKey: "", eventId: "evt_1" })).toEqual({
      ok: false,
      error: "missing_luma_credentials",
    });

    const seen: Array<{ url: string; method?: string; redirect?: RequestRedirect; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({
        url,
        method: init?.method,
        redirect: init?.redirect,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (url.endsWith("/v1/events/cancel/request")) {
        return new Response(JSON.stringify({ cancellation_token: "ctok_luma_1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const okRes = await dispatchLumaCancelEvent({
      apiKey: "luma_key_cancel",
      eventId: "evt_cancel_1",
      fetchFn: mockFetch,
    });
    expect(okRes).toEqual({ ok: true, status: 200 });
    expect(seen[0]).toEqual({
      url: LUMA_CANCEL_EVENT_REQUEST_URL,
      method: "POST",
      redirect: "error",
      headers: { "x-luma-api-key": "luma_key_cancel", "content-type": "application/json" },
      body: { event_id: "evt_cancel_1" },
    });
    expect(seen[1]).toEqual({
      url: LUMA_CANCEL_EVENT_URL,
      method: "POST",
      redirect: "error",
      headers: { "x-luma-api-key": "luma_key_cancel", "content-type": "application/json" },
      body: { event_id: "evt_cancel_1", cancellation_token: "ctok_luma_1", should_refund: false },
    });

    // Fallback when /v1/events/cancel/request is unsupported (404)
    const fallbackSeen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fallbackRes = await dispatchLumaCancelEvent({
      apiKey: "luma_key_cancel",
      eventId: "evt_cancel_fb",
      fetchFn: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fallbackSeen.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        if (url.endsWith("/v1/events/cancel/request")) return new Response("{}", { status: 404 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(fallbackRes).toEqual({ ok: true, status: 200 });
    expect(fallbackSeen.map(s => s.url)).toEqual([LUMA_CANCEL_EVENT_REQUEST_URL, LUMA_CANCEL_EVENT_URL]);
    expect(fallbackSeen[1]?.body).toEqual({ event_id: "evt_cancel_fb", event_api_id: "evt_cancel_fb" });

    const badHost = await dispatchLumaCancelEvent({
      apiKey: "luma_key_cancel",
      eventId: "evt_cancel_1",
      baseUrl: "https://evil.example",
      fetchFn: mockFetch,
    });
    expect(badHost).toEqual({ ok: false, error: "invalid_request_url" });

    const devLoopback = await dispatchLumaCancelEvent({
      apiKey: "luma_key_cancel",
      eventId: "evt_cancel_2",
      baseUrl: "http://127.0.0.1:45555",
      env: { PLATFORM_ENV: "dev" },
      fetchFn: mockFetch,
    });
    expect(devLoopback).toEqual({ ok: true, status: 200 });
    expect(seen[2]?.url).toBe("http://127.0.0.1:45555/v1/events/cancel/request");
    expect(seen[3]?.url).toBe("http://127.0.0.1:45555/v1/events/cancel");

    const httpErr = await dispatchLumaCancelEvent({
      apiKey: "luma_key_cancel",
      eventId: "evt_cancel_3",
      fetchFn: async () => new Response("{}", { status: 404 }),
    });
    expect(httpErr).toEqual({ ok: false, status: 404, error: "http_404" });
  });

  test("dispatchMeetupCancelEvent sends CancelEvent GraphQL mutation with redirect:error and checks GraphQL errors", async () => {
    expect(await dispatchMeetupCancelEvent({ accessToken: "", eventId: "m_1" })).toEqual({
      ok: false,
      error: "missing_meetup_credentials",
    });

    const seen: Array<{ url: string; redirect?: RequestRedirect; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({
        url,
        redirect: init?.redirect,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return Response.json({ data: { cancelEvent: { event: { id: "m_cancel_1", status: "CANCELLED" }, errors: [] } } });
    };

    const okRes = await dispatchMeetupCancelEvent({
      accessToken: "meetup_tok_1",
      eventId: "m_cancel_1",
      fetchFn: mockFetch,
    });
    expect(okRes).toEqual({ ok: true, status: 200 });
    expect(seen[0]?.url).toBe(MEETUP_GRAPHQL_ENDPOINT);
    expect(seen[0]?.redirect).toBe("error");
    expect(seen[0]?.headers.authorization).toBe("Bearer meetup_tok_1");
    expect(String(seen[0]?.body.query)).toContain("mutation CancelEvent");
    expect(seen[0]?.body.variables).toEqual({ input: { eventId: "m_cancel_1" } });

    const badHost = await dispatchMeetupCancelEvent({
      accessToken: "meetup_tok_1",
      eventId: "m_cancel_1",
      graphqlUrl: "https://evil.example/gql",
      fetchFn: mockFetch,
    });
    expect(badHost).toEqual({ ok: false, error: "invalid_request_url" });

    const gqlErr = await dispatchMeetupCancelEvent({
      accessToken: "meetup_tok_1",
      eventId: "m_cancel_2",
      fetchFn: async () => Response.json({ errors: [{ message: "forbidden" }] }),
    });
    expect(gqlErr).toEqual({ ok: false, status: 200, error: "graphql_error" });

    const payloadErr = await dispatchMeetupCancelEvent({
      accessToken: "meetup_tok_1",
      eventId: "m_cancel_3",
      fetchFn: async () => Response.json({
        data: { cancelEvent: { event: null, errors: [{ code: "NOT_FOUND", message: "missing" }] } },
      }),
    });
    expect(payloadErr).toEqual({ ok: false, status: 200, error: "meetup_cancel_event_error" });
  });
});
