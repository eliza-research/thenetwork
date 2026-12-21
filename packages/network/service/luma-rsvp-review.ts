import { canApproveExternalEventRsvp, canConfirmExternalEventRsvp } from "@thenetwork/core/rules/externalEventBridge";
import { canBeMatched, isMinor } from "../../core/src/policy.ts";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import { effectiveAgeAt, lowestAge } from "@thenetwork/platform/age";
import { isAppId, type AppId } from "@thenetwork/platform/apps";
import { resolveConsent } from "@thenetwork/platform/consent";
import { normalizePhone } from "@thenetwork/platform/phone";
import { Schema } from "effect";
import type { readLumaGuest } from "./luma-guest.ts";
import { currentStaffHold } from "./staff-safety-holds.ts";

const GUEST_ID_RE = /^gst-[a-zA-Z0-9_-]{1,195}$/;
const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validTimestamp(at: unknown): at is number {
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;
}

function cleanToken(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL_CHAR.test(value) && !LONE_SURROGATE.test(value);
}

function isCanonicalPhone(value: unknown): value is string {
  return typeof value === "string" && normalizePhone(value) === value;
}

const commandSchema = Schema.Union([
  Schema.Struct({ action: Schema.Literal("prepare"), guestId: Schema.String, verifiedPhone: Schema.String }),
  Schema.Struct({ action: Schema.Literal("reconcile"), guestId: Schema.String }),
]);

export type LumaRsvpCommand = typeof commandSchema.Type;

export function parseLumaRsvpCommand(input: unknown): LumaRsvpCommand | undefined {
  if (!isPlainObject(input)) return undefined;
  let command: LumaRsvpCommand;
  try {
    command = Schema.decodeUnknownSync(commandSchema)(input);
  } catch {
    return undefined;
  }
  const expectedKeys = command.action === "prepare" ? ["action", "guestId", "verifiedPhone"] : ["action", "guestId"];
  const actualKeys = Object.keys(input);
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((k) => !expectedKeys.includes(k))) return undefined;
  if (!GUEST_ID_RE.test(command.guestId)) return undefined;
  if (command.action === "prepare" && !isCanonicalPhone(command.verifiedPhone)) return undefined;
  return command;
}

type ReviewResult =
  | { ok: true; status: "reserved" | "approved" | "pending_approval" | "waitlist" | "declined" }
  | { ok: true; status: "pending_approval" | "waitlist" | "declined"; approved: false }
  | { ok: false; reason: "not_found" | "not_reviewed" | "provider_unavailable" | "provider_already_approved" | "guest_ineligible" | "approval_binding_conflict" };

type ReviewScope = { app: AppId; city: string; eventId: string };
type WebhookNotification = "registration" | "decline";

function awaitingLumaApproval(status: string | null): status is "pending_approval" | "waitlist" {
  return status === "pending_approval" || status === "waitlist";
}

function canReadUnreviewed(status: string | null, notification: WebhookNotification | undefined): boolean {
  return (notification === "registration" && status === "declined")
    || (notification === "decline" && awaitingLumaApproval(status));
}

async function findReviewCandidate(tx: SQL, scope: ReviewScope, guestId: string, providerId: string | null, now: Date, lock: boolean) {
  const [candidate] = await tx<{
    id: string; external_event_id: string; approved_external_cap: number;
    status: string | null; stated_age: number | null; luma_review_phone_hash: string | null;
    luma_reviewed_at: Date | null; luma_confirmed_at: Date | null;
  }[]>`
    select e.id, e.external_event_id, e.approved_external_cap,
           r.status, r.stated_age, r.luma_review_phone_hash, r.luma_reviewed_at, r.luma_confirmed_at
    from platform.external_events e
    left join platform.external_event_rsvps r on r.event_id = e.id and r.guest_external_id = ${guestId} and r.platform = 'luma'
    where e.id = ${scope.eventId} and e.app_id = ${scope.app} and e.city = ${scope.city}
      and e.platform = 'luma' and e.status in ('published', 'active') and e.start_at > ${now}
      and e.review_approved and e.is_public and e.hide_guest_list and e.approval_required and e.external_crowd_disclosed
      and e.external_event_id is not null and (${providerId}::text is null or e.external_event_id = ${providerId})
      and not exists (
        select 1 from platform.external_events other
        where other.platform = 'luma' and other.external_event_id = e.external_event_id and other.id <> e.id
      )
    ${lock ? tx`for update of e` : tx``}
  `;
  return candidate;
}

export async function reviewLumaRsvp(input: {
  tx: SQL;
  accounts: Accounts;
  scope: ReviewScope;
  guestId: string;
  now: () => number;
  readGuest: (eventId: string, guestId: string) => ReturnType<typeof readLumaGuest>;
  action: { kind: "prepare"; reviewer: string; verifiedPhone: string }
    | { kind: "reconcile" }
    | { kind: "webhook"; providerEventId: string; notification?: WebhookNotification };
}): Promise<ReviewResult> {
  const { tx, accounts, scope, guestId, action } = input;
  if (!scope || !isAppId(scope.app) || !cleanToken(scope.city, 120) || !cleanToken(scope.eventId, 200) || !GUEST_ID_RE.test(guestId)) {
    return { ok: false, reason: "not_found" };
  }
  if (action.kind === "prepare") {
    if (!cleanToken(action.reviewer, 200)) return { ok: false, reason: "guest_ineligible" };
    if (!isCanonicalPhone(action.verifiedPhone)) return { ok: false, reason: "approval_binding_conflict" };
  }
  if (action.kind === "webhook" && !cleanToken(action.providerEventId, 200)) {
    return { ok: false, reason: "not_found" };
  }
  const initialNowMs = input.now();
  if (!validTimestamp(initialNowMs)) return { ok: false, reason: "provider_unavailable" };
  const expectedProviderId = action.kind === "webhook" ? action.providerEventId : null;
  const notification = action.kind === "webhook" ? action.notification : undefined;
  const before = await findReviewCandidate(tx, scope, guestId, expectedProviderId, new Date(initialNowMs), false);
  if (!before) return { ok: false, reason: "not_found" };
  if (action.kind !== "prepare" && !before.luma_reviewed_at && !canReadUnreviewed(before.status, notification)) {
    return { ok: false, reason: "not_reviewed" };
  }
  if (before.stated_age === null) return { ok: false, reason: "not_found" };
  const [claim] = await tx<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock(hashtextextended(${JSON.stringify(["luma-rsvp", scope.eventId, guestId])}, 0)) as locked
  `;
  if (!claim?.locked) return { ok: false, reason: "provider_unavailable" };
  const guest = await input.readGuest(before.external_event_id, guestId);
  if (guest.kind !== "guest") return { ok: false, reason: "provider_unavailable" };
  const nowMs = input.now();
  if (!validTimestamp(nowMs)) return { ok: false, reason: "provider_unavailable" };
  const now = new Date(nowMs);
  const row = await findReviewCandidate(tx, scope, guestId, before.external_event_id, now, true);
  if (!row || row.stated_age === null || !row.status || !["approved", "pending_approval", "waitlist", "declined"].includes(row.status)) {
    return { ok: false, reason: "not_found" };
  }
  const awaitingApproval = awaitingLumaApproval(guest.status);
  const unreviewed = action.kind !== "prepare" && row.luma_reviewed_at === null;
  if (unreviewed) {
    if (!canReadUnreviewed(row.status, notification)) return { ok: false, reason: "not_reviewed" };
    if (notification === "decline" && awaitingLumaApproval(row.status) && guest.status !== "declined") {
      return { ok: true, status: row.status, approved: false };
    }
    if (notification === "registration" && (!awaitingApproval || !guest.screening.confirmedAdult18Plus)) {
      return { ok: true, status: "declined", approved: false };
    }
  }
  if (guest.status === "declined") {
    await tx`
      update platform.external_event_rsvps
      set status = 'declined', luma_review_actor = null, luma_review_phone_hash = null,
          luma_reviewed_at = null, luma_confirmed_at = null, updated_at = ${now}
      where event_id = ${row.id} and guest_external_id = ${guestId}
    `;
    return unreviewed ? { ok: true, status: "declined", approved: false } : { ok: true, status: "declined" };
  }
  if (action.kind === "prepare" && !awaitingApproval) {
    return { ok: false, reason: guest.status === "approved" ? "provider_already_approved" : "guest_ineligible" };
  }

  const phone = isCanonicalPhone(guest.phone) ? guest.phone : undefined;
  const phoneHash = phone ? accounts.phoneHash(phone) : null;
  const matches = action.kind === "prepare" ? phone === action.verifiedPhone : phoneHash === row.luma_review_phone_hash;
  const bindingsAgree = matches && (row.luma_reviewed_at === null || row.luma_review_phone_hash === phoneHash);
  const [capacity] = await tx<{n: number; duplicate_phone: boolean}[]>`
    select count(*)::int as n,
      coalesce(bool_or(luma_review_phone_hash = ${phoneHash}), false) as duplicate_phone
    from platform.external_event_rsvps
    where event_id = ${row.id} and guest_external_id <> ${guestId}
      and (status = 'approved' or luma_reviewed_at is not null)
  `;
  if (unreviewed) {
    const status = guest.status === "waitlist" || (capacity?.n ?? 0) >= row.approved_external_cap
      ? "waitlist" : "pending_approval";
    const [reopened] = await tx`
      update platform.external_event_rsvps
      set status = ${status}, updated_at = ${now}
      where event_id = ${row.id} and guest_external_id = ${guestId}
        and status = 'declined' and luma_reviewed_at is null and luma_review_phone_hash is null
      returning id
    `;
    return reopened ? { ok: true, status, approved: false } : { ok: false, reason: "not_reviewed" };
  }
  const eligible = (awaitingApproval || guest.status === "approved") && phoneHash !== null && bindingsAgree && !capacity?.duplicate_phone
    && guest.screening.confirmedAdult18Plus && await canReserve({
      tx, accounts, app: scope.app, phone: phone ?? undefined, phoneHash, statedAge: row.stated_age, nowMs,
      answered: guest.screening.answeredScreeningQuestion, occupied: capacity?.n ?? 0, cap: row.approved_external_cap,
    });

  if (action.kind === "prepare") {
    if (!bindingsAgree || capacity?.duplicate_phone) return { ok: false, reason: "approval_binding_conflict" };
    if (!eligible) return { ok: false, reason: "guest_ineligible" };
    if (!row.luma_reviewed_at) {
      await tx`
        update platform.external_event_rsvps
        set status = ${guest.status}, luma_review_actor = ${action.reviewer},
            luma_review_phone_hash = ${phoneHash}, luma_reviewed_at = ${now}, updated_at = ${now}
        where event_id = ${row.id} and guest_external_id = ${guestId} and luma_reviewed_at is null
      `;
    }
    return { ok: true, status: "reserved" };
  }

  const confirmed = eligible && canConfirmExternalEventRsvp(row.luma_reviewed_at !== null, guest.status === "approved");
  const status = confirmed ? "approved" : guest.status === "waitlist" && row.luma_review_phone_hash !== null ? "waitlist" : "pending_approval";
  if (row.status !== status || confirmed !== (row.luma_confirmed_at !== null)) {
    const saved = await tx`
      update platform.external_event_rsvps
      set status = ${status}, luma_confirmed_at = ${confirmed ? now : null}, updated_at = ${now}
      where event_id = ${row.id} and guest_external_id = ${guestId}
        and luma_review_phone_hash is not distinct from ${row.luma_review_phone_hash}
        and (luma_review_phone_hash is not null or ${status} = 'pending_approval')
      returning id
    `;
    if (!saved.length) return { ok: false, reason: "guest_ineligible" };
  }
  return eligible ? { ok: true, status } : { ok: false, reason: "guest_ineligible" };
}

type LumaContact = {
  tx: SQL;
  accounts: Accounts;
  app: AppId;
  phone?: string;
  phoneHash: string;
  statedAge: number;
  nowMs: number;
};

async function canReserve(input: LumaContact & {
  answered: boolean;
  occupied: number;
  cap: number;
}): Promise<boolean> {
  return await lumaContactEligible(input) && canApproveExternalEventRsvp({
    attendeeAge: input.statedAge, banned: false, optedOut: false, held: false,
    currentApprovedExternal: input.occupied,
    approvedExternalCap: input.cap,
    answeredScreeningQuestion: input.answered,
  });
}

export async function lumaContactEligible({ tx, accounts, app, phone, phoneHash, statedAge, nowMs }: LumaContact): Promise<boolean> {
  if (!isAppId(app) || !validTimestamp(nowMs) || !cleanToken(phoneHash, 256)) return false;
  if (!Number.isSafeInteger(statedAge) || statedAge < 0 || statedAge > 150) return false;
  if (phone !== undefined && (!isCanonicalPhone(phone) || accounts.phoneHash(phone) !== phoneHash)) return false;
  const binding = await accounts.store.findPhoneByHash(phoneHash);
  if (binding && (!isCanonicalPhone(binding.e164) || accounts.phoneHash(binding.e164) !== phoneHash)) return false;
  if (binding?.hold != null || (phone && await accounts.held(phone))) return false;
  const e164 = phone ?? binding?.e164;
  const person = e164 ? await accounts.personFor(e164) : undefined;
  if (person && e164) {
    const [current] = await tx`select id from platform.people where id = ${person.id}::uuid and deleted_at is null for share`;
    if (!current || (await accounts.personFor(e164))?.id !== person.id) return false;
  }
  const standing = await accounts.store.ageStanding(person?.id ?? null, phoneHash);
  const age = lowestAge(statedAge, effectiveAgeAt(standing, nowMs));
  if (age === undefined || !canBeMatched(age) || isMinor(age)) return false;
  if (await accounts.store.isSuppressed(phoneHash) || await accounts.store.isBanned(phoneHash, person?.id)) return false;
  if (e164 && resolveConsent(await accounts.store.lastConsent(e164, app)) === "opted_out") return false;
  if (!person) return true;
  const hold = await currentStaffHold(tx, app, person.id);
  if (hold.local || hold.global || await accounts.activeSafetyQuarantine(person.id) || await accounts.store.minorSignalOpen(person.id)) return false;
  const [reportHold] = await tx`select 1 from platform.report_safety_carryovers where person_id = ${person.id}::uuid and app_id = ${app} limit 1`;
  return !reportHold;
}
