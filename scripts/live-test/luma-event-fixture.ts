import { Option, Schema } from "effect";
import { DAY, HOUR } from "../../packages/core/src/clock.ts";
import {
  LUMA_API_BASE,
  buildLumaCreateEventRequest,
  buildStandardScreeningQuestions,
  executeExternalEventRequest,
} from "../../packages/core/src/externalEvents.ts";
import type { EnvMap } from "./types.ts";

const teamCalendar = Schema.Struct({ id: Schema.String, is_personal: Schema.Literal(false) });
const decodeKey = Schema.decodeUnknownOption(Schema.Struct({
  id: Schema.String,
  scope: Schema.Struct({ type: Schema.Literal("calendar"), calendar: teamCalendar }),
  calendar: teamCalendar,
}));
const decodeCreatedEvent = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));
const emptyGuestCount = Schema.Struct({ guests: Schema.Literal(0), tickets: Schema.Literal(0) });
const decodeFixtureIdentity = Schema.decodeUnknownOption(Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  access: Schema.Literal("manage"),
  calendar_id: Schema.String,
  created_by_api_key_id: Schema.String,
  url: Schema.String,
  registration_open: Schema.Literal(false),
  guest_counts: Schema.Struct({
    approved: emptyGuestCount,
    pending_approval: emptyGuestCount,
    waitlist: emptyGuestCount,
    invited: emptyGuestCount,
    declined: emptyGuestCount,
    checked_in: emptyGuestCount,
  }),
}));
const decodePrivateConfiguration = Schema.decodeUnknownOption(Schema.Struct({
  visibility: Schema.Literal("private"),
  show_guest_list: Schema.Literal(false),
  max_capacity: Schema.NullOr(Schema.Number),
  registration_questions: Schema.Array(Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    required: Schema.Literal(true),
    question_type: Schema.Literal("text"),
  })),
}));
const decodeFreeApprovalTicket = Schema.decodeUnknownOption(Schema.Struct({
  entries: Schema.Tuple([Schema.Struct({ type: Schema.Literal("free"), require_approval: Schema.Literal(true) })]),
}));
const decodeCancellation = Schema.decodeUnknownOption(Schema.Struct({
  cancellation_token: Schema.String,
  is_paid: Schema.Literal(false),
  guest_count: Schema.Literal(0),
}));

export async function verifyLumaEventFixture({ slug, seats, env, nowMs }: {
  slug: string;
  seats: "available" | "full";
  env: EnvMap;
  nowMs: number;
}) {
  const apiKey = env.LUMA_API_KEY?.trim();
  const calendarId = env.LIVE_TEST_LUMA_CALENDAR_ID?.trim();
  if (!apiKey || !calendarId) return { ok: false, reason: "missing_luma_calendar_configuration" } as const;

  const fetchFixture: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "manual" });
  const headers = { "x-luma-api-key": apiKey, "content-type": "application/json" };
  const request = async (path: string, body?: Record<string, unknown>) => {
    try {
      const response = await fetchFixture(LUMA_API_BASE + path, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const data: unknown = await response.json().catch(() => undefined);
      return { status: response.status, data };
    } catch {
      return { status: 0, data: undefined };
    }
  };
  const authorization = await request("/v1/api-keys/get-self");
  const key = decodeKey(authorization.data);
  if (authorization.status !== 200 || Option.isNone(key) || !/^apik-[a-zA-Z0-9_-]+$/.test(key.value.id) ||
    key.value.scope.calendar.id !== calendarId || key.value.calendar.id !== calendarId) {
    return { ok: false, reason: "unexpected_luma_calendar", providerStatus: authorization.status } as const;
  }

  const interest = "board_games";
  const title = `Network integration test ${slug}`;
  const startMs = nowMs + 2 * DAY;
  const built = buildLumaCreateEventRequest({
    id: slug,
    city: "nyc",
    platform: "luma",
    source: "official_api",
    title,
    interest,
    description: "This is a synthetic integration test. Do not attend.",
    venueName: "Fixture Public Cafe",
    venueAddress: "Fixture venue address, New York, NY",
    arrivalLandmark: "Fixture meeting point",
    isPublicVenue: true,
    venueWalkInCapacity: seats === "available" ? 4 : 2,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(startMs + HOUR).toISOString(),
    timezone: "America/New_York",
    anchorFirstName: "Test Host",
    confirmedNetworkAnchors: 1,
    confirmedNetworkTotal: 2,
    targetRoomSize: 4,
    reviewApproved: true,
    allParticipantsAdult: true,
    hideGuestList: true,
    approvalRequired: true,
    externalCrowdDisclosed: true,
  }, apiKey, { visibility: "private" });
  const expectedCap = seats === "available" ? 2 : 0;
  if (!built.ok || built.approvedExternalCap !== expectedCap ||
    (expectedCap === 0 && built.request.body.registration_open !== false)) {
    return { ok: false, reason: "invalid_luma_fixture" } as const;
  }

  const created = await executeExternalEventRequest({
    ...built.request,
    body: { ...built.request.body, slug, registration_open: false, reminders_disabled: true },
  }, { fetchImpl: fetchFixture });
  const event = decodeCreatedEvent(created.data);
  const pendingCleanup = (reason: string, providerStatus: number) =>
    ({ ok: false, reason, providerStatus, fixture: slug, cleanup: "manual_required" }) as const;
  if (created.status !== 200 || Option.isNone(event) || !/^evt-[a-zA-Z0-9_-]+$/.test(event.value.id)) {
    return pendingCleanup("luma_create_unconfirmed", created.status);
  }

  const eventId = event.value.id;
  const eventQuery = new URLSearchParams({ event_id: eventId });
  const eventPath = `/v1/events/get?${eventQuery}`;
  const apiKeyId = key.value.id;
  const isOwnedEmptyFixture = ({ status, data }: Awaited<ReturnType<typeof request>>) => {
    const identity = decodeFixtureIdentity(data);
    return status === 200 && Option.isSome(identity) && identity.value.id === eventId &&
      identity.value.name === title && identity.value.calendar_id === calendarId && identity.value.created_by_api_key_id === apiKeyId &&
      [`https://luma.com/${slug}`, `https://lu.ma/${slug}`].includes(identity.value.url);
  };
  const readback = await request(eventPath);
  if (!isOwnedEmptyFixture(readback)) {
    return pendingCleanup("luma_fixture_identity_or_guest_check_failed", readback.status);
  }

  const settings = decodePrivateConfiguration(readback.data);
  const expectedQuestions = buildStandardScreeningQuestions(interest);
  const settingsMatch = Option.isSome(settings) &&
    (expectedCap === 0 || settings.value.max_capacity === expectedCap) &&
    settings.value.registration_questions.length === expectedQuestions.length &&
    expectedQuestions.every(expected => settings.value.registration_questions.some(actual =>
      actual.id === expected.id && actual.label === expected.label));
  const ticketQuery = new URLSearchParams({ event_id: eventId, include_hidden: "true" });
  const tickets = await request(`/v1/events/ticket-types/list?${ticketQuery}`);
  const approvalMatches = tickets.status === 200 && Option.isSome(decodeFreeApprovalTicket(tickets.data));

  const prepared = await request("/v1/events/cancel/request", { event_id: eventId });
  const cancellation = decodeCancellation(prepared.data);
  if (prepared.status !== 200 || Option.isNone(cancellation) || !cancellation.value.cancellation_token.trim()) {
    return pendingCleanup("luma_cancellation_not_eligible", prepared.status);
  }
  const beforeCancellation = await request(eventPath);
  if (!isOwnedEmptyFixture(beforeCancellation)) {
    return pendingCleanup("luma_fixture_changed_before_cancellation", beforeCancellation.status);
  }
  const cancelled = await request("/v1/events/cancel", { event_id: eventId, cancellation_token: cancellation.value.cancellation_token });
  if (cancelled.status !== 200) return pendingCleanup("luma_cancellation_unconfirmed", cancelled.status);
  const removed = await request(eventPath);
  if (removed.status !== 404) return pendingCleanup("luma_removal_unconfirmed", removed.status);
  if (!settingsMatch || !approvalMatches) return { ok: false, reason: "luma_configuration_mismatch", cancelled: true } as const;
  return { ok: true, approvedExternalCap: expectedCap, cancelled: true } as const;
}
