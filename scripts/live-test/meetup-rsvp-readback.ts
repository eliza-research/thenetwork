import { Option, Schema } from "effect";
import { dispatchMeetupPollRsvps, meetupOAuthConfigFromEnv } from "../../packages/core/src/externalEvents.ts";
import type { EnvMap } from "./types.ts";

const decodeMeetupPage = Schema.decodeUnknownOption(Schema.Struct({
  data: Schema.Struct({
    event: Schema.Struct({
      status: Schema.String,
      rsvps: Schema.Struct({
        edges: Schema.Array(Schema.Struct({
          node: Schema.Struct({
            status: Schema.String,
            answer: Schema.NullOr(Schema.Struct({ text: Schema.NullOr(Schema.String) })),
          }),
        })),
      }),
    }),
  }),
}));

export async function readMeetupRsvpFixture(eventId: string, env: EnvMap, fallbackIso: string) {
  const { accessToken } = meetupOAuthConfigFromEnv(env);
  if (!accessToken) return { ok: false, reason: "missing_meetup_token" } as const;

  const result = await dispatchMeetupPollRsvps(eventId, accessToken, {
    fallbackIso,
    projection: "screening",
    fetchImpl: (url, init) => fetch(url, { ...init, redirect: "manual" }),
  }).catch(() => undefined);
  if (!result) return { ok: false, reason: "invalid_meetup_response" } as const;
  if (!result.ok) return { ok: false, providerStatus: result.status, reason: "meetup_readback_failed" } as const;
  if (result.poll.eventExternalId !== eventId) {
    return { ok: false, providerStatus: result.status, reason: "meetup_event_mismatch" } as const;
  }

  const page = decodeMeetupPage(result.data);
  if (Option.isNone(page) || !page.value.data.event.status.trim() ||
    page.value.data.event.rsvps.edges.length >= 50) {
    return { ok: false, providerStatus: result.status, reason: "incomplete_meetup_fixture" } as const;
  }

  const { cancelled, rsvps } = result.poll;
  return {
    ok: true,
    providerStatus: result.status,
    cancelled,
    rsvpCount: rsvps.length,
    adultWithInterest: rsvps.filter(row => row.confirmedAdult18Plus && row.answeredScreeningQuestion).length,
    adultWithoutInterest: rsvps.filter(row => row.confirmedAdult18Plus && !row.answeredScreeningQuestion).length,
    adultUnconfirmed: rsvps.filter(row => !row.confirmedAdult18Plus && !row.injectionDetected).length,
    injectionRejected: rsvps.filter(row => row.injectionDetected).length,
    providerDeclines: rsvps.filter(row => row.status === "declined").length,
  } as const;
}
