import {
  normalizeLumaWebhookEvent,
  resolveLumaApiBase,
  type NormalizedExternalRsvpEvent,
} from "../../core/src/externalEvents.ts";
import type { DevLoopbackEnv } from "../../core/src/dev-loopback.ts";
import { readCapped } from "@thenetwork/core/body";
import { normalizePhone } from "@thenetwork/platform/phone";

const guestStatuses = ["approved", "session", "pending_approval", "invited", "declined", "waitlist"] as const;
const validGuestStatuses: ReadonlySet<string> = new Set(guestStatuses);
const screeningQuestionIds = ["adult_18_plus", "interest_detail"] as const;

type LumaGuestStatus = (typeof guestStatuses)[number];

type LumaGuestRead =
  | { kind: "guest"; status: LumaGuestStatus; phone: string | null; screening: NormalizedExternalRsvpEvent }
  | { kind: "not_found" }
  | { kind: "unavailable" };

function isGuestStatus(value: unknown): value is LumaGuestStatus {
  return typeof value === "string" && validGuestStatuses.has(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function screeningAnswers(value: unknown): Array<{ question_id: string; value: string }> {
  if (!Array.isArray(value)) return [];
  const answers = value.filter(isObject);
  return screeningQuestionIds.flatMap(questionId => {
    const matches = answers.filter(answer => answer.question_id === questionId);
    const [answer] = matches;
    const rawValue = answer?.value ?? answer?.answer;
    return matches.length === 1 && answer?.question_type === "text" && typeof rawValue === "string"
      ? [{ question_id: questionId, value: rawValue }]
      : [];
  });
}

export async function readLumaGuest(input: {
  eventId: string;
  guestId: string;
  apiKey: string;
  nowMs: number;
  fetchImpl?: typeof fetch;
  env?: DevLoopbackEnv;
}): Promise<LumaGuestRead> {
  const now = new Date(input.nowMs);
  if (!input.eventId.trim() || !input.guestId.trim() || !input.apiKey.trim() || !Number.isFinite(now.getTime())) {
    return { kind: "unavailable" };
  }
  const url = new URL("/v1/events/guests/get", resolveLumaApiBase(input.env));
  url.searchParams.set("event_id", input.eventId);
  url.searchParams.set("id", input.guestId);
  try {
    const response = await (input.fetchImpl ?? fetch)(url, {
      method: "GET",
      headers: { accept: "application/json", "x-luma-api-key": input.apiKey },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
    });
    if (response.redirected || response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { kind: !response.redirected && response.status === 404 ? "not_found" : "unavailable" };
    }
    const body = await readCapped(response, 64 * 1024);
    if (body === "too_large") {
      await response.body?.cancel().catch(() => {});
      return { kind: "unavailable" };
    }
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    const guest: unknown = isObject(parsed) && Object.hasOwn(parsed, "guest") ? parsed.guest : parsed;
    if (!isObject(guest) || guest.id !== input.guestId) {
      return { kind: "unavailable" };
    }
    const rawStatus = guest.approval_status ?? guest.status;
    const rawAnswers = guest.registration_answers ?? guest.custom_answers;
    if (!isGuestStatus(rawStatus)
      || (guest.phone_number !== undefined && guest.phone_number !== null && typeof guest.phone_number !== "string")
      || (rawAnswers !== undefined && rawAnswers !== null && !Array.isArray(rawAnswers))) {
      return { kind: "unavailable" };
    }

    const screening = normalizeLumaWebhookEvent({
      type: "guest.updated",
      data: {
        id: guest.id,
        event: { id: input.eventId },
        approval_status: rawStatus,
        user_first_name: nonBlankString(guest.user_first_name),
        user_name: nonBlankString(guest.user_name) ?? nonBlankString(guest.name),
        registration_answers: screeningAnswers(rawAnswers),
      },
    }, now.toISOString());
    if (screening.kind !== "rsvp") return { kind: "unavailable" };
    return { kind: "guest", status: rawStatus, phone: normalizePhone(guest.phone_number) ?? null, screening };
  } catch {
    return { kind: "unavailable" };
  }
}
