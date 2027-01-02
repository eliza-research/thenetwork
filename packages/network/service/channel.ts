import { createHash } from "node:crypto";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { DAY, MINUTE, UNDER_18_AGE_DECLINE, UNDER_MIN_AGE_DECLINE, isAppId, isCareerDomain, isCity, isLoveDomain, isFriendshipDomain, type Category, type City, type MemberId, type Presence, type TimeOption, type WorkIntroState } from "@thenetwork/core";
import { brandOf, copy as ntwrkCopy, copyFor, ELIZA_NOTICE } from "../src/copy.ts";
import { plans } from "@thenetwork/engine";
import { arrivalRelayDeliveryPrefix, blooioRecipientPolicy, nonVideoWorkIntro, bookedReminderKey, bookedReminderKind, bookedReminderWindow, crewFormedPrefix, crewOfferDeliveryPrefix, emptyIntentPrefix, forbiddenProvider, gatheringRepeatOppPrefix, meetingFeedbackKey, meetupPivotDeliveryPrefix, noneYetPrefix, presentFor, replacementProbeKey, replacementProbePrefix, retryFoundPrefix, reviewApproved, standingRenewalPrefix, storedCrewFormedCurrent, storedCrewOfferCurrent, storedEmptyIntentCurrent, storedInterruptionSurveyCurrent, storedNoneYetCurrent, storedRetryFoundCurrent, storedStandingRenewalCurrent, storedWorkBounceCurrent, waitingNoticeDeliveryPrefix, weeklyCheckinDeliveryPrefix, workBouncePrefix, type BookedReminderKind, type NetworkState, type StoredReview } from "../src/network.ts";
import { noShowPingLateMin } from "@thenetwork/core/rules/meetupArrival";
import { interruptionFeedbackPrefix } from "../src/interruption-feedback.ts";
import { cleanPhrase } from "../../core/src/smsCopy.ts";
import { RESCHEDULE_QUEUE_PREFIX, rescheduleNoticeCurrent, rescheduleOfferKey, rescheduleUpdateKey, rescheduleUpdatePrefix, VENUE_SWAP_PREFIX, venueSwapUpdateKey } from "../src/rescheduling.ts";
import { OutboundQueue, WAITING, type AppChecks, type ClaimCheck, type MessageKind, type QueueRow, type RecipientCheck } from "@thenetwork/blooio/queue";
import { ChannelSendError, type Clock, type ChannelAdapter as ProviderAdapter, type StatusUpdate } from "@thenetwork/blooio/types";
import type { NetworkRuntime } from "./runtime.ts";
import { APPS, type AppInfo } from "@thenetwork/platform/apps";
import { isMemberInvitationLink } from "../src/invitation.ts";
import { EXPECTED_INVITATION_PREFIX } from "./expected-invitation-store.ts";
import { cofounderDeliveryIdPrefix } from "@thenetwork/core/rules/cofounderDispatch";
import { bookingNoticeRosterCurrent, originalBookingNoticeCurrent } from "@thenetwork/core/rules/meetingReschedule";
import { bookingNoticePending, bookingNoticeReceived, bookingNoticeReceiptMayArrive, bookingNoticeRetryMs, dayBeforeReminderEndMs, feedbackClaimWindow, meetingFeedbackPrefix, queuedBookingCancellationClaim, queuedMeetingFeedbackClaim, queuedReminderClaim, settlementDelayMs } from "@thenetwork/core/rules/meetingSettlement";
import { lateArrivalDeliveryPrefix } from "@thenetwork/core/rules/groupLateArrival";
import { deferredNoShowPingKey, evaluateMeetupPhase, noShowPingDeliveryKey, noShowPingDeliveryPrefix, noShowPingText, type MeetupCoordRecord } from "../src/meetup-coord.ts";
import { isPanicHaltedState } from "../src/relay.ts";
import { parseLateArrivalDeliveryId } from "../src/group-late-arrival.ts";
import { bookedCancellationAllowed, bookedCancellationPrefix, bookedDropNoticeAllowed, bookedDropNoticePrefix, closedOpportunityRowStale, queuedAcceptanceReleaseAllowed, queuedProbePolicy } from "@thenetwork/core/rules/outboundAdmission";
import { bookedGroupCanContinue } from "@thenetwork/core/rules/opportunityLifecycle";
import { engineQuestionDeliveryPrefix, queuedEngineQuestionAllowed } from "@thenetwork/core/rules/engineAsks";
import { friendPlanProbeDeliveryPrefix } from "@thenetwork/core/rules/friendshipPlanTimeChoice";
import { queuedPlanProbeAllowed } from "@thenetwork/core/rules/planDispatch";
import { queuedProbeRosterAdmission } from "./probe-roster-admission.ts";
import { probeAvailability } from "@thenetwork/core/rules/probeDispatch";
import { reengagementDeliveryPrefix, reengagementMayDispatch } from "@thenetwork/core/rules/outreachPolicy";
import { recoveryPlanCanProceed } from "@thenetwork/core/rules/bookedGroupReplacement";
import { birthColumns, birthFieldsOf, effectiveAgeOf, effectiveParticipation, presenceOf, type AgeRow } from "./snapshot.ts";
import { storedAgeReading, type StoredAgeFlags } from "./teen-roster.ts";
import { lockGatheringAdmission, monthlyGatheringInvitePrefix } from "./monthly-gathering-delivery.ts";
import { lockGatheringNoticeAdmission, monthlyGatheringNoticePrefix } from "./monthly-gathering-notices.ts";
import { lockPublicEventContact, publicEventContactAdmission } from "./public-event-admission.ts";
import { lockPeerOpportunityContact, peerOpportunityContactRestricted } from "./peer-opportunity-admission.ts";
import { approvedVenueBookingLink, bookingNoticeRevision, venueBookingNoticeBase, venueBookingNoticeKey } from "../src/venue-booking-link.ts";
import { friendshipPlanOfferedWindows, friendshipPlanProbeDeliveryKey, friendshipPlanTimeOptions } from "../src/friendship-plan-time-choice.ts";
import { BOOKING_GAP } from "../src/plans.ts";
import { localDateParts, tzForCity } from "../src/outreach.ts";

/**
 * Fixed carrier/brand compliance replies contain zero member data. Exempting exact static
 * templates strictly scoped to `app` prevents another member's private facet (e.g.
 * "no networking-heavy events") from falsely parking mandatory HELP/STOP/START/leave/under-age
 * compliance replies without exempting another app's templates.
 */
export function isStaticComplianceCopy(app: AppInfo, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === ELIZA_NOTICE || trimmed === UNDER_18_AGE_DECLINE || trimmed === UNDER_MIN_AGE_DECLINE) return true;
  const c = app.id === "ntwrk" ? ntwrkCopy : copyFor(brandOf(app));
  return trimmed === app.brand.help
    || trimmed === app.brand.stop
    || trimmed === app.brand.start
    || trimmed === app.brand.stoppedHint
    || trimmed === app.brand.leftHint
    || trimmed === app.brand.underAge
    || (app.brand.underAgeEs !== undefined && trimmed === app.brand.underAgeEs)
    || trimmed === c.leftApp
    || trimmed === c.notInApp
    || trimmed === c.stopWelcomeBack
    || trimmed === c.stopWelcomeBackPaused;
}

/** The apps' own domains: the Network's fixed copy names them ("you're in friends.help and peon.biz" / https://<domain>/connect), so the contact check allows them. */
const OWN_DOMAINS = Object.values(APPS).flatMap(a => [`https://${a.domain}/connect`, `https://${a.domain}`, `www.${a.domain}`, a.domain]);

type TerminalNotice = "acceptance" | "booking";

const bookedNear = (starts: number[] | null, at: number): boolean =>
  Array.isArray(starts) && starts.some(start => Math.abs(start - at) < BOOKING_GAP);

async function rescheduleAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "reschedule_changed" };
  if (!row.memberId || !row.oppId || (row.kind !== "transactional" && row.kind !== "reply")) return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  const booking = saved?.state.opps.find(opp => opp.id === row.oppId);
  if (!booking) return refused;
  const accepted = new Set(booking.status.filter(([, status]) => status === "yes").map(([id]) => id));
  const roster = [...new Set(booking.participants.filter(id => accepted.has(id)))].sort();
  const draft = booking.reschedule;
  const rosterBookedStarts = draft && row.id === rescheduleOfferKey(draft, row.memberId)
    ? saved.state.opps
        .filter(opp => opp.id !== booking.id && !nonVideoWorkIntro(opp) && opp.stage === "scheduled" && opp.meetingAt !== undefined
          && opp.status.some(([id, status]) => status === "yes" && roster.includes(id)))
        .map(opp => opp.meetingAt!)
    : null;
  const bookedNearProposed = !!draft && bookedNear(rosterBookedStarts, draft.proposedAt);
  return rescheduleNoticeCurrent({ ...booking, current: booking.stage === "scheduled" }, roster, row.memberId, row.id, now, !bookedNearProposed)
    ? { ok: true } : refused;
}

const infoNoticeKinds = ["reply", "transactional", "proactive"] as const;

async function storedInfoNoticeAdmission(
  tx: SQL,
  row: QueueRow,
  runtimeId: string,
  reason: string,
  opts: { kinds: readonly QueueRow["kind"][]; requireOpp?: boolean },
  current: (state: NetworkState, memberId: MemberId) => boolean,
): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason };
  if (!opts.kinds.includes(row.kind) || !row.memberId || (opts.requireOpp && !row.oppId)) return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  if (!saved || !current(saved.state, row.memberId)) return refused;
  const [msg] = opts.requireOpp
    ? await tx`select id from network.messages where app_id=${row.app} and id=${row.id} and member_id=${row.memberId}
      and opportunity_id=${row.oppId!} and direction='outbound' and type='info' and body=${row.text}`
    : await tx`select id from network.messages where app_id=${row.app} and id=${row.id} and member_id=${row.memberId}
      and direction='outbound' and type='info' and body=${row.text}`;
  return msg ? { ok: true } : refused;
}

function retryFoundAdmission(tx: SQL, row: QueueRow, runtimeId: string): Promise<RecipientCheck> {
  return storedInfoNoticeAdmission(tx, row, runtimeId, "retry_found_changed",
    { kinds: ["transactional"], requireOpp: true }, (state, memberId) => storedRetryFoundCurrent(state, memberId, row.id));
}

function workBounceAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  return storedInfoNoticeAdmission(tx, row, runtimeId, "work_bounce_changed",
    { kinds: infoNoticeKinds, requireOpp: true }, (state, memberId) => storedWorkBounceCurrent(state, memberId, row.oppId!, row.id, now));
}

function crewFormedAdmission(tx: SQL, row: QueueRow, runtimeId: string): Promise<RecipientCheck> {
  return storedInfoNoticeAdmission(tx, row, runtimeId, "crew_formed_changed",
    { kinds: infoNoticeKinds }, (state, memberId) => storedCrewFormedCurrent(state, memberId, row.id));
}

function noneYetAdmission(tx: SQL, row: QueueRow, runtimeId: string): Promise<RecipientCheck> {
  return storedInfoNoticeAdmission(tx, row, runtimeId, "none_yet_changed",
    { kinds: infoNoticeKinds }, (state, memberId) => storedNoneYetCurrent(state, memberId, row.id));
}

async function standingRenewalAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "standing_renewal_changed" };
  if (row.kind !== "proactive" || !row.memberId) return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  if (!saved) return refused;
  const rows = await tx<{ id: string; objective: string; details: string | null; status: "active" | "paused" | "closed"; created_at: Date; horizon_days: number }[]>`
    select id, objective, details, status, created_at, horizon_days from network.intents
    where app_id=${row.app} and member_id=${row.memberId}`;
  const storedIntents = rows.map(r => ({ id: r.id, objective: r.objective, details: r.details ?? undefined,
    status: r.status, createdAt: new Date(r.created_at).getTime(), horizonDays: r.horizon_days }));
  return storedStandingRenewalCurrent(saved.state, row.memberId, row.id, now, storedIntents) ? { ok: true } : refused;
}

async function emptyIntentAdmission(tx: SQL, row: QueueRow, rt: NetworkRuntime, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "empty_intent_changed" };
  if (row.kind !== "proactive" || !row.memberId) return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${rt.pg.id}`;
  if (!saved) return refused;
  const [member] = await tx<(Parameters<typeof effectiveParticipation>[0] & { prefs: { categoriesOptIn?: unknown; onlyWhenAsked?: unknown } | null })[]>`
    select prefs, participation_state, participation_window, opted_out from network.members
    where app_id=${row.app} and id=${row.memberId} and account_status='active' and not opted_out`;
  if (!member) return refused;
  const [msg] = await tx`select id from network.messages where app_id=${row.app} and id=${row.id} and member_id=${row.memberId}
    and direction='outbound' and type='info' and body=${row.text}`;
  if (!msg) return refused;
  const rows = await tx<{ id: string; objective: string; category: string; details: string | null; status: "active" | "paused" | "closed"; created_at: Date; horizon_days: number }[]>`
    select id, objective, category, details, status, created_at, horizon_days from network.intents
    where app_id=${row.app} and member_id=${row.memberId}`;
  const storedIntents = rows.map(r => ({ id: r.id, objective: r.objective, category: r.category as Category,
    details: r.details ?? undefined, status: r.status, createdAt: new Date(r.created_at).getTime(), horizonDays: r.horizon_days }));
  const prefs = { categoriesOptIn: Array.isArray(member.prefs?.categoriesOptIn)
      ? member.prefs.categoriesOptIn.filter((c): c is string => typeof c === "string") : [],
    onlyWhenAsked: member.prefs?.onlyWhenAsked === true };
  const today = localDateParts(now, tzForCity(rt.city)).day;
  return effectiveParticipation(member, now).state !== "paused"
    && storedEmptyIntentCurrent(saved.state, row.memberId, row.id, now, today, storedIntents, prefs) ? { ok: true } : refused;
}

async function venueSwapNoticeAdmission(tx: SQL, row: QueueRow, runtimeId: string): Promise<RecipientCheck> {
  const refused = { ok: false, reason: "venue_swap_changed" } as const;
  if (row.kind !== "transactional" || !row.memberId || !row.oppId) return { ok: true };
  const named = /^(?:.*?\s)?Quick tweak for .+: let's do (.+) instead\. Still works for you\?$/.exec(row.text);
  if (!named) return { ok: true };
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  const opp = saved?.state.opps.find(o => o.id === row.oppId);
  if (!opp || opp.stage !== "scheduled" || !opp.venue) return refused;
  if (new Map(opp.status).get(row.memberId) !== "yes") return refused;
  const name = cleanPhrase(opp.venue);
  const withArea = opp.venueArea ? `${name} (${cleanPhrase(opp.venueArea)})` : name;
  return named[1] === name || named[1] === withArea ? { ok: true } : refused;
}

async function backupPivotNoticeAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused = { ok: false, reason: "backup_pivot_changed" } as const;
  const keyed = row.id.startsWith(meetupPivotDeliveryPrefix);
  let keyedVenueId: string | undefined;
  if (keyed) {
    if ((row.kind !== "transactional" && row.kind !== "reply") || !row.memberId || !row.oppId) return refused;
    const rest = row.id.slice(meetupPivotDeliveryPrefix.length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return refused;
    try { keyedVenueId = decodeURIComponent(rest.slice(0, sep)); } catch { return refused; }
  }
  const quickPivot = /^Quick pivot: .+ (?:is closed|is full), so (?:let's meet at|the meetup moved to) .+/.test(row.text);
  const noBackup = !keyed ? /^Heads up: (.+?) was reported (?:closed|full) and I don't have a verified backup nearby right now\./.exec(row.text) : null;
  if (!keyed) {
    if (row.kind !== "transactional" || !row.memberId || !row.oppId) return { ok: true };
    if (!quickPivot && !noBackup) return { ok: true };
  }
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  const meetup = saved?.state.meetups?.meetups.find(m => m.meetupId === row.oppId);
  if (!meetup || meetup.closed || meetup.met || !meetup.confirmed.includes(row.memberId!)) return refused;
  const phase = evaluateMeetupPhase(now, meetup.startMs, meetup.met);
  if (phase !== "pre_brief" && phase !== "active_arrival") return refused;
  if (keyed && meetup.activeVenueId !== keyedVenueId) return refused;
  if (quickPivot) {
    if (!meetup.pivoted || meetup.activeVenueId !== meetup.backupVenueId) return refused;
    const [venue] = await tx<{ available: boolean }[]>`select status = 'active' and is_public and city = ${meetup.city} as available
      from platform.venues where id = ${meetup.activeVenueId} for share`;
    return venue && !venue.available ? refused : { ok: true };
  }
  if (keyed) return { ok: true };
  if (!meetup.pivoted) return { ok: true };
  const opp = saved?.state.opps.find(o => o.id === row.oppId);
  const activeName = opp?.venueId === meetup.activeVenueId ? opp.venue : meetup.venueName;
  return activeName !== undefined && noBackup?.[1] === activeName ? { ok: true } : refused;
}

async function waitingNoticeAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused = { ok: false, reason: "waiting_notice_changed" } as const;
  const keyed = row.id.startsWith(waitingNoticeDeliveryPrefix);
  if (keyed) {
    if ((row.kind !== "reply" && row.kind !== "transactional" && row.kind !== "proactive") || !row.memberId || !row.oppId) return refused;
    const rest = row.id.slice(waitingNoticeDeliveryPrefix.length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return refused;
    let keyedOppId: string;
    try { keyedOppId = decodeURIComponent(rest.slice(0, sep)); } catch { return refused; }
    if (keyedOppId !== row.oppId) return refused;
  } else {
    if (!row.memberId || !row.oppId) return { ok: true };
    if (!/Still haven't heard back from the others\./.test(row.text)) return { ok: true };
  }
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  const meetup = saved?.state.meetups?.meetups.find(m => m.meetupId === row.oppId);
  if (!meetup || meetup.closed || meetup.met || !meetup.confirmed.includes(row.memberId) || !meetup.arrivedIds.includes(row.memberId)) return refused;
  if (!meetup.confirmed.some(id => !meetup.checkedInIds.includes(id))) return refused;
  if (evaluateMeetupPhase(now, meetup.startMs, meetup.met) !== "active_arrival") return refused;
  if (!keyed) return { ok: true };
  const [msg] = await tx`select id from network.messages where app_id=${row.app} and id=${row.id} and member_id=${row.memberId}
    and opportunity_id=${row.oppId} and direction='outbound' and type='info' and body=${row.text}`;
  return msg ? { ok: true } : refused;
}

function noShowPingContextHash(id: string, meetup: MeetupCoordRecord): string {
  return createHash("sha256").update(JSON.stringify([id, meetup.startMs, meetup.activeVenueId, meetup.firstArrivedAtMs ?? meetup.startMs])).digest("hex");
}

async function noShowPingAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused = { ok: false, reason: "no_show_ping_changed" } as const;
  const keyed = row.id.startsWith(noShowPingDeliveryPrefix);
  if (!keyed && row.text !== noShowPingText && !row.text.endsWith(` ${noShowPingText}`)) return { ok: true };
  if (!row.memberId || !row.oppId || row.kind !== "transactional") return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select saved.state from network.network_state saved
    join network.messages msg on msg.app_id=saved.app_id and msg.id=${row.id}
    where saved.app_id=${row.app} and saved.id=${runtimeId} and msg.member_id=${row.memberId}
      and msg.opportunity_id=${row.oppId} and msg.direction='outbound' and msg.type='reminder' and msg.body=${row.text}`;
  const meetup = saved?.state.meetups?.meetups.find(m => m.meetupId === row.oppId);
  const opp = saved?.state.opps.find(o => o.id === row.oppId);
  if (!meetup || meetup.closed || meetup.met || !meetup.noShowPingSent || !meetup.arrivedIds.length
    || !meetup.confirmed.includes(row.memberId) || meetup.checkedInIds.includes(row.memberId)
    || opp?.stage !== "scheduled" || opp.meetingAt !== meetup.startMs
    || evaluateMeetupPhase(now, meetup.startMs, meetup.met) !== "active_arrival") return refused;
  const revision = opp.scheduleRevision ?? 0;
  if (!keyed) {
    const current = !row.quietHeld && row.createdAt >= (meetup.firstArrivedAtMs ?? meetup.startMs) + noShowPingLateMin * MINUTE
      && evaluateMeetupPhase(row.createdAt, meetup.startMs) === "active_arrival";
    return current ? { ok: true } : refused;
  }
  const quietKey = opp.teenRuleAt === undefined && opp.status.some(([id, status]) => id === row.memberId && status === "yes")
    ? deferredNoShowPingKey(meetup, row.memberId, revision, now) : undefined;
  const current = row.id === quietKey
    || (row.id === noShowPingDeliveryKey(opp.id, row.memberId, revision)
      && (!row.quietHeld || (quietKey !== undefined && row.admissionContextHash === noShowPingContextHash(row.id, meetup))));
  return current ? { ok: true } : refused;
}

async function arrivalRelayAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused = { ok: false, reason: "arrival_relay_changed" } as const;
  if ((row.kind !== "reply" && row.kind !== "transactional" && row.kind !== "proactive") || !row.memberId || !row.oppId) return refused;
  const parts = row.id.slice(arrivalRelayDeliveryPrefix.length).split(":");
  if (parts.length !== 4 && parts.length !== 5) return refused;
  let keyedOppId: string, keyedVenueId: string;
  try {
    keyedOppId = decodeURIComponent(parts[0]!);
    keyedVenueId = decodeURIComponent(parts[1]!);
  } catch { return refused; }
  if (!keyedOppId || !keyedVenueId || keyedOppId !== row.oppId) return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  const meetup = saved?.state.meetups?.meetups.find(m => m.meetupId === row.oppId);
  if (!meetup || meetup.closed || meetup.met || meetup.activeVenueId !== keyedVenueId || !meetup.confirmed.includes(row.memberId)) return refused;
  if (isPanicHaltedState(saved?.state.relay, meetup.participants, row.oppId)) return refused;
  const phase = evaluateMeetupPhase(now, meetup.startMs, meetup.met);
  if (phase !== "pre_brief" && phase !== "active_arrival") return refused;
  const booking = saved?.state.opps.find(o => o.id === row.oppId);
  if (booking?.stage !== "scheduled" || booking.meetingAt !== meetup.startMs) return refused;
  const revision = booking.scheduleRevision ?? 0;
  const createdPhase = evaluateMeetupPhase(row.createdAt, meetup.startMs);
  const current = parts.length === 5
    ? parts[2] === `r${revision}`
    : revision === 0 && (createdPhase === "pre_brief" || createdPhase === "active_arrival");
  if (!current) return refused;
  const [msg] = await tx`select id from network.messages where app_id=${row.app} and id=${row.id} and member_id=${row.memberId}
    and opportunity_id=${row.oppId} and direction='outbound' and type='relay' and body=${row.text}`;
  return msg ? { ok: true } : refused;
}

type AdmissionAuthorityRow = AgeRow & {
  minor_signal_at: Date | string | null;
  banned: boolean | null;
  staff_held: boolean | null;
  report_held: boolean | null;
};

type StoredFlagColumns = {
  minor: boolean | null;
  minorSignal: boolean | null;
  minorReported: boolean | null;
  ageConflict: boolean | null;
  ageUnknown: boolean | null;
  minorClearedAt: number | null;
};

function storedFlagsOf(row: Partial<StoredFlagColumns>): StoredAgeFlags {
  return {
    minor: row.minor ?? undefined,
    minorSignal: row.minorSignal ?? undefined,
    minorReported: row.minorReported ?? undefined,
    ageConflict: row.ageConflict ?? undefined,
    ageUnknown: row.ageUnknown ?? undefined,
    minorClearedAt: row.minorClearedAt ?? undefined,
  };
}

function admissionAuthorityAllowed(row: AdmissionAuthorityRow, flags: StoredAgeFlags, now: number): boolean {
  if (row.banned !== false || row.staff_held !== false || row.report_held !== false) return false;
  const minorSignalAt = row.minor_signal_at != null ? new Date(row.minor_signal_at).getTime() : undefined;
  if (minorSignalAt !== undefined && !Number.isFinite(minorSignalAt)) return false;
  const reading = storedAgeReading(effectiveAgeOf(row, now), flags, birthFieldsOf(row, now).ageConflict === true, minorSignalAt);
  return reading.adult && !reading.signal;
}

async function interruptionSurveyAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "interruption_survey_changed" };
  if (row.kind !== "proactive" || !row.memberId) return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where app_id=${row.app} and id=${runtimeId}`;
  if (!saved || !storedInterruptionSurveyCurrent(saved.state, row.app, row.memberId, row.id, now)) return refused;
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const [member] = await tx<(Parameters<typeof effectiveParticipation>[0] & AdmissionAuthorityRow)[]>`select a.age as matching_age,
      ((m.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing,
      ${birthColumns(tx)}, a.minor_signal_at, a.banned, a.staff_held, a.report_held,
      m.participation_state, m.participation_window, m.opted_out
    from network.members m
    join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
    left join platform.people p on p.id=m.person_id
    where m.app_id=${row.app} and m.id=${row.memberId} and m.account_status='active' and not m.opted_out`;
  const storedMember = saved.state.members.find(item => item.id === row.memberId);
  return member && admissionAuthorityAllowed(member, storedMember ?? {}, now)
    && effectiveParticipation(member, now).state !== "paused" ? { ok: true } : refused;
}

/** spec/outreachPolicy.md, "Re-engagement requires current evidence of silence" */
async function reengagementAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "reengagement_changed" };
  if (row.kind !== "proactive" || !row.memberId) return refused;
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const [entry] = await tx<(Parameters<typeof effectiveParticipation>[0] & AdmissionAuthorityRow & StoredFlagColumns & {
    ts: Date; onlyWhenAsked: boolean | null; reengaged: boolean | null;
    lastInbound: number | null; lastAskAt: number | null; heldHighAt: number | null;
  })[]>`select msg.ts, a.age as matching_age,
      ((current.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing,
      ${birthColumns(tx)}, a.minor_signal_at, a.banned, a.staff_held, a.report_held,
      current.participation_state, current.participation_window, current.opted_out,
      member."onlyWhenAsked", member.reengaged, member."lastInbound", member."lastAskAt", member."heldHighAt",
      member.minor, member."minorSignal", member."minorReported", member."ageConflict", member."ageUnknown", member."minorClearedAt"
    from network.messages msg
    join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    join lateral jsonb_to_recordset(saved.state->'members') as member(
      id text, "onlyWhenAsked" boolean, reengaged boolean, "lastInbound" float8, "lastAskAt" float8, "heldHighAt" float8,
      minor boolean, "minorSignal" boolean, "minorReported" boolean, "ageConflict" boolean, "ageUnknown" boolean, "minorClearedAt" float8
    ) on member.id=msg.member_id
    join network.members current on current.app_id=msg.app_id and current.id=msg.member_id
    join platform.matching_ages a on a.app_id=msg.app_id and a.member_id=msg.member_id
    left join platform.people p on p.id=current.person_id
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId}
      and current.account_status='active' and not current.opted_out
      and msg.direction='outbound' and msg.type='question' and msg.body=${row.text}`;
  return entry && admissionAuthorityAllowed(entry, storedFlagsOf(entry), now)
    && effectiveParticipation(entry, now).state !== "paused"
    && entry.lastInbound !== null && entry.lastAskAt !== null
    && reengagementMayDispatch(entry.onlyWhenAsked === true, entry.reengaged === true, entry.lastInbound, entry.lastAskAt,
      entry.heldHighAt ?? 0, entry.ts.getTime(), now) ? { ok: true } : refused;
}

async function weeklyCheckinAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "weekly_checkin_changed" };
  if (!row.memberId) return refused;
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const [entry] = await tx<(Parameters<typeof effectiveParticipation>[0] & AdmissionAuthorityRow & StoredFlagColumns & {
    weekly: boolean | null; onlyWhenAsked: boolean | null;
  })[]>`select a.age as matching_age,
      ((current.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing,
      ${birthColumns(tx)}, a.minor_signal_at, a.banned, a.staff_held, a.report_held,
      current.participation_state, current.participation_window, current.opted_out,
      member.weekly, member."onlyWhenAsked",
      member.minor, member."minorSignal", member."minorReported", member."ageConflict", member."ageUnknown", member."minorClearedAt"
    from network.messages msg
    join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    join lateral jsonb_to_recordset(saved.state->'members') as member(
      id text, weekly boolean, "onlyWhenAsked" boolean,
      minor boolean, "minorSignal" boolean, "minorReported" boolean, "ageConflict" boolean, "ageUnknown" boolean, "minorClearedAt" float8
    ) on member.id=msg.member_id
    join network.members current on current.app_id=msg.app_id and current.id=msg.member_id
    join platform.matching_ages a on a.app_id=msg.app_id and a.member_id=msg.member_id
    left join platform.people p on p.id=current.person_id
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId}
      and current.account_status='active' and not current.opted_out
      and msg.direction='outbound' and msg.type in ('question', 'checkin') and msg.body=${row.text}`;
  return entry && entry.weekly === true && entry.onlyWhenAsked !== true
    && admissionAuthorityAllowed(entry, storedFlagsOf(entry), now)
    && effectiveParticipation(entry, now).state !== "paused" ? { ok: true } : refused;
}

/** spec/crewOffer.md, "An offer resolves after every reply or once more than three days pass" */
async function crewOfferAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "crew_offer_changed" };
  if (!row.memberId) return refused;
  const [entry] = await tx<{ state: NetworkState }[]>`select saved.state
    from network.messages msg
    join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId}
      and msg.direction='outbound' and msg.type='crew_offer' and msg.body=${row.text}`;
  if (!entry || !storedCrewOfferCurrent(entry.state, row.memberId, row.id, now)) return refused;
  const crewId = row.id.slice(crewOfferDeliveryPrefix.length).split(":")[0]!;
  const offer = entry.state.plans?.crewOffers.find(o => o.crew.id === crewId);
  const roster = offer ? [...new Set(offer.crew.members)] : [];
  const peers = roster.filter(id => id !== row.memberId);
  if (!peers.length) return refused;
  const [pairGuard] = await tx<{ restricted: boolean }[]>`select (
    exists (
      select 1 from network.edges edge where edge.app_id=${row.app} and edge.type in ('blocked', 'avoid')
        and ((edge.from_id=${row.memberId} and edge.to_id in ${tx(peers)})
          or (edge.to_id=${row.memberId} and edge.from_id in ${tx(peers)}))
    )
    or exists (
      select 1 from platform.person_blocks block
      join network.members rec on rec.app_id=${row.app} and rec.id=${row.memberId}
      join network.members other on other.app_id=${row.app} and other.id in ${tx(peers)}
      where (block.from_person=rec.person_id and block.to_person=other.person_id)
         or (block.from_person=other.person_id and block.to_person=rec.person_id)
    )
  ) as restricted`;
  if (pairGuard?.restricted) return refused;
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const authorityRows = await tx<(AgeRow & {
    id: string;
    minor_signal_at: Date | null;
    banned: boolean;
    staff_held: boolean;
    report_held: boolean;
  })[]>`select m.id, a.age as matching_age,
      ((m.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing,
      ${birthColumns(tx)}, a.minor_signal_at, a.banned, a.staff_held, a.report_held
    from network.members m
    left join platform.people p on p.id=m.person_id
    left join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
    where m.app_id=${row.app} and m.id in ${tx(roster)}`;
  for (const id of roster) {
    const authority = authorityRows.find(r => r.id === id);
    if (!authority || authority.banned || authority.staff_held || authority.report_held) return refused;
    const member = entry.state.members.find(x => x.id === id);
    const fields = birthFieldsOf(authority, now);
    const reading = storedAgeReading(
      effectiveAgeOf(authority, now),
      member ?? {},
      fields.ageConflict === true,
      authority.minor_signal_at ? new Date(authority.minor_signal_at).getTime() : undefined,
    );
    if (!reading.adult || reading.signal) return refused;
  }
  return { ok: true };
}

async function venueBookingNoticesCurrent(tx: SQL, app: string, runtimeId: string, ids: string[], now: number,
  queued?: Pick<QueueRow, "id" | "memberId" | "oppId" | "text">): Promise<boolean> {
  const linked = ids.filter(venueBookingNoticeBase);
  if (!linked.length) return true;
  const rows = await tx<{ id: string; member_id: string; body: string; booking: NetworkState["opps"][number] }[]>`select msg.id, msg.member_id, msg.body, item.value as booking
    from network.messages msg
    join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    join lateral jsonb_array_elements(saved.state->'opps') item(value) on item.value->>'id'=msg.opportunity_id
    where msg.app_id=${app} and msg.id in ${tx(linked)} and msg.direction='outbound' and msg.type='proposal' and msg.body is not null`;
  return rows.length === linked.length && rows.every(({ id, member_id, body, booking }) => {
    const noticeRevision = bookingNoticeRevision(id);
    const exactMessage = !!booking.venueId && venueBookingNoticeBase(id) === venueBookingNoticeKey(booking.id, member_id, booking.venueId, noticeRevision)
      && (!queued || (queued.id === id && queued.memberId === member_id && queued.oppId === booking.id && queued.text === body));
    const accepted = booking.status.some(([member, status]) => member === member_id && status === "yes");
    return !!approvedVenueBookingLink(booking, member_id, accepted, now, body, exactMessage, undefined, noticeRevision);
  });
}

export async function originalBookingNoticeStale(tx: SQL, app: string, runtimeId: string, ids: string[], clock: Clock,
  queued?: Pick<QueueRow, "id" | "memberId" | "oppId" | "text">): Promise<boolean> {
  if (!ids.length) return false;
  const rows = await tx<{
    id: string;
    scheduled: boolean; confirmed: boolean | null; revision: number | null; meeting_at: Date | null;
    work_intro: WorkIntroState | null;
    group_booking: boolean | null; roster_recorded: boolean; roster_includes_recipient: boolean | null; roster_accepted: boolean;
  }[]>`select msg.id,opp.meeting_at,
    booking."workIntro" as work_intro,
    (booking.id is not null and opp.state='SCHEDULED') as scheduled,
    (seat.role='participant' and seat.status='confirmed') as confirmed,booking."scheduleRevision" as revision,
    opp.kind='group' as group_booking,msg.booking_roster_member_ids is not null as roster_recorded,
    msg.member_id=any(msg.booking_roster_member_ids) as roster_includes_recipient,
    not exists (select 1 from unnest(msg.booking_roster_member_ids) named(member_id) where not exists (
      select 1 from network.participations current_seat
      join lateral jsonb_array_elements(booking.status) accepted(seat)
        on accepted.seat->>0=current_seat.member_id and accepted.seat->>1='yes'
      where current_seat.app_id=msg.app_id and current_seat.opportunity_id=msg.opportunity_id
        and current_seat.member_id=named.member_id and current_seat.role='participant'
        and current_seat.status in ('pending','confirmed')
    )) as roster_accepted
    from network.messages msg
    left join network.opportunities opp on opp.app_id=msg.app_id and opp.id=msg.opportunity_id
    left join network.participations seat on seat.app_id=msg.app_id and seat.opportunity_id=msg.opportunity_id and seat.member_id=msg.member_id
    left join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    left join lateral jsonb_to_recordset(saved.state->'opps') as booking(id text,"scheduleRevision" int,status jsonb,"workIntro" jsonb) on booking.id=msg.opportunity_id
    where msg.app_id=${app} and msg.id in ${tx(ids)} and msg.direction='outbound' and msg.type='proposal' and msg.opportunity_id is not null`;
  const now = clock.now();
  return rows.some(row => {
    const deadlineAt = row.work_intro
      ? (row.work_intro.videoSlotAt ?? row.work_intro.followupDueAt ?? (row.meeting_at?.getTime() ?? now) + 7 * DAY)
      : (row.meeting_at?.getTime() ?? now);
    return !originalBookingNoticeCurrent(row.scheduled === true, row.confirmed === true,
      (row.revision ?? 0) === bookingNoticeRevision(row.id), deadlineAt - now)
      || !bookingNoticeRosterCurrent(row.group_booking === true, row.roster_recorded, row.roster_includes_recipient === true, row.roster_accepted);
  })
    || !await venueBookingNoticesCurrent(tx, app, runtimeId, ids, now, queued);
}

function terminalNotice(row: QueueRow): TerminalNotice | undefined {
  if (!row.oppId || !row.memberId || (row.kind !== "transactional" && row.kind !== "reply")) return;
  const key = `${row.oppId}:${row.memberId}`;
  if (row.id === `opportunity-release:${key}`) return "acceptance";
  if (row.kind === "transactional" && row.id === `${bookedCancellationPrefix}${key}`) return "booking";
}

type BookingReceipt = { status: string; sent_at: Date | null; gateway_reply: boolean };

function receivedBookingNotice(receipt: BookingReceipt, now: number): boolean {
  return bookingNoticeReceived(receipt.status, receipt.sent_at?.getTime() ?? -1, now);
}

type BookingReceiptRequest = { oppId: string; memberId: MemberId; revision: number; lane: string | null };

export async function currentBookingReceipts(tx: SQL, app: string, bookings: readonly BookingReceiptRequest[]): Promise<Map<number, BookingReceipt | undefined>> {
  const expected = bookings.map(({ oppId, memberId, revision, lane }, idx) => {
    const lanePrefix = lane === "Cofounder" ? `${cofounderDeliveryIdPrefix}reveal:` : "";
    return { idx, opp_id: oppId, member_id: memberId, kind: revision === 0 ? "proposal" : "scheduling",
      notice_id: revision === 0 ? null : `${lanePrefix}${rescheduleUpdateKey(oppId, revision, memberId)}`,
      swap_id: revision === 0 ? null : `${lanePrefix}${venueSwapUpdateKey(oppId, revision, memberId)}` };
  });
  const notices = await tx<(BookingReceipt & { idx: number })[]>`select expected.idx, exact.status, exact.sent_at, exact.gateway_reply
    from jsonb_to_recordset(${expected}::jsonb) as expected(idx int,opp_id text,member_id text,kind text,notice_id text,swap_id text)
    cross join lateral (
      select receipt.status,receipt.sent_at,notice.inbound_id is not null as gateway_reply from network.messages notice
      join platform.outbound receipt on receipt.app_id=notice.app_id and receipt.id=notice.id and receipt.member_id=notice.member_id
      where notice.app_id=${app} and notice.opportunity_id=expected.opp_id and notice.member_id=expected.member_id
        and notice.direction='outbound' and notice.type=expected.kind and (expected.notice_id is null or notice.id in (expected.notice_id,expected.swap_id))
      order by notice.id limit 2 for share of receipt
    ) as exact`;
  const receipts = new Map<number, BookingReceipt | undefined>();
  for (const notice of notices) receipts.set(notice.idx, receipts.has(notice.idx) ? undefined : notice);
  return receipts;
}

export async function currentBookingReceipt(tx: SQL, app: string, oppId: string, memberId: MemberId,
  revision: number, lane: string | null): Promise<BookingReceipt | undefined> {
  return (await currentBookingReceipts(tx, app, [{ oppId, memberId, revision, lane }])).get(0);
}

async function cancellationBookingReceipts(tx: SQL, app: string, oppId: string, memberId: string,
  revision: number, lane: string | null): Promise<BookingReceipt[]> {
  const deliveryPrefix = lane === "Cofounder" ? `${cofounderDeliveryIdPrefix}reveal:` : "";
  const prefix = `${deliveryPrefix}${rescheduleUpdatePrefix(oppId)}`;
  const suffix = `:${memberId}`;
  const notices = await tx<(BookingReceipt & { id: string; type: string })[]>`select notice.id,notice.type,receipt.status,receipt.sent_at,
    notice.inbound_id is not null as gateway_reply
    from network.messages notice join platform.outbound receipt
      on receipt.app_id=notice.app_id and receipt.id=notice.id and receipt.member_id=notice.member_id
    where notice.app_id=${app} and notice.opportunity_id=${oppId} and notice.member_id=${memberId} and notice.direction='outbound'
      and (notice.type='proposal' or (${revision > 0} and notice.type='scheduling' and starts_with(notice.id,${prefix})))
    for share of receipt`;
  return notices.filter(notice => {
    if (notice.type === "proposal") return true;
    const candidate = Number(notice.id.slice(prefix.length, -suffix.length));
    return Number.isSafeInteger(candidate) && candidate > 0 && candidate <= revision
      && notice.id === `${deliveryPrefix}${rescheduleUpdateKey(oppId, candidate, memberId)}`;
  });
}

async function releaseAdmission(tx: SQL, row: QueueRow, kind: TerminalNotice, runtimeId: string, now: number): Promise<ClaimCheck> {
  const refused = { ok: false, reason: "opportunity_release_changed" } as const;
  if (!row.memberId || !row.oppId) return refused;
  const booked = kind === "booking";
  const proof = booked
    ? [{ id: row.oppId, stage: "closed", closedFrom: "scheduled", bookedTold: [row.memberId] }]
    : [{ id: row.oppId, stage: "closed", closedFrom: "probing", askedAgain: [row.memberId] }];
  const [release] = await tx<{ state: string; meeting_at: Date | null; status: string; told: boolean; revision: number; lane: string | null }[]>`select opp.state,opp.meeting_at,seat.status,
    coalesce(schedule."scheduleRevision",0) as revision,schedule.lane,
    coalesce((saved.state->'opps') @> ${proof}::jsonb,false) as told from network.messages msg
    join network.opportunities opp on opp.app_id=msg.app_id and opp.id=msg.opportunity_id
    join network.participations seat on seat.app_id=msg.app_id and seat.opportunity_id=opp.id and seat.member_id=msg.member_id
    left join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    left join lateral jsonb_to_recordset(case when ${booked} then saved.state->'opps' end) as schedule(id text,"scheduleRevision" int,lane text) on schedule.id=opp.id
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId} and msg.opportunity_id=${row.oppId}
      and msg.direction='outbound' and msg.type='cancellation' and msg.body=${row.text} and seat.role='participant'`;
  if (!release) return refused;
  if (!booked) return queuedAcceptanceReleaseAllowed(release.state === "SKIPPED", release.status === "available", release.told) ? { ok: true } : refused;
  const start = release.meeting_at?.getTime() ?? now;
  const current = bookedCancellationAllowed(release.state === "CANCELLED", release.status === "accepted", release.told, start - now);
  const receipts = current ? await cancellationBookingReceipts(tx, row.app, row.oppId, row.memberId, release.revision, release.lane) : [];
  switch (queuedBookingCancellationClaim(current, receipts.some(receipt => receivedBookingNotice(receipt, now)),
    receipts.some(receipt => bookingNoticeReceiptMayArrive(receipt.status, receipt.gateway_reply)))) {
    case "SendCancellation": return { ok: true };
    case "WaitForCancellationReceipt":
      return { ok: false, reason: "booking_notice_pending", retryAt: Math.min(now + bookingNoticeRetryMs, start) };
    default: return refused;
  }
}

async function dropNoticeAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<ClaimCheck> {
  const refused = { ok: false, reason: "drop_notice_changed" } as const;
  if (!row.memberId || !row.oppId || row.kind !== "transactional") return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state saved
    join network.messages msg on msg.app_id=saved.app_id and msg.id=${row.id}
    where saved.app_id=${row.app} and saved.id=${runtimeId} and msg.opportunity_id=${row.oppId} and msg.member_id=${row.memberId}
      and msg.type='cancellation' and msg.direction='outbound' and msg.body=${row.text}`;
  const opp = saved?.state.opps.find(o => o.id === row.oppId);
  if (!opp?.meetingAt) return refused;
  const status = new Map(opp.status);
  const yes = [...new Set(opp.participants)].filter(p => status.get(p) === "yes").length;
  return bookedDropNoticeAllowed(opp.stage === "scheduled" && bookedGroupCanContinue(yes, false),
    status.get(row.memberId) === "yes", opp.meetingAt - now) ? { ok: true } : refused;
}

async function bookedReminderAdmission(tx: SQL, row: QueueRow, kind: BookedReminderKind, runtimeId: string, now: number): Promise<ClaimCheck> {
  const refused = { ok: false, reason: "booking_reminder_changed" } as const;
  if (!row.memberId || !row.oppId || row.kind !== "transactional") return refused;
  const [meeting] = await tx<{ meeting_at: Date | null; revision: number; lane: string | null; venue: string | null }[]>`select opp.meeting_at,
    coalesce(schedule."scheduleRevision",0) as revision,schedule.lane,schedule.venue from network.messages msg
    join network.opportunities opp on opp.app_id=msg.app_id and opp.id=msg.opportunity_id
    join network.participations seat on seat.app_id=msg.app_id and seat.opportunity_id=opp.id and seat.member_id=msg.member_id
    join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    join lateral jsonb_to_recordset(saved.state->'opps') as schedule(id text,"scheduleRevision" int,lane text,stage text,venue text) on schedule.id=opp.id
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId} and msg.opportunity_id=${row.oppId}
      and msg.direction='outbound' and msg.type='reminder' and msg.body=${row.text} and opp.state='SCHEDULED'
      and seat.role='participant' and seat.status='confirmed' and schedule.stage='scheduled'`;
  if (!meeting?.meeting_at) return refused;
  const start = meeting.meeting_at.getTime();
  const namedVenue = /(?:Reminder: .*? at |Still good for .*? at )(.+)(?:\. Have fun!|\? Tell me)/.exec(row.text)?.[1];
  const venueCurrent = namedVenue === undefined || namedVenue === meeting.venue;
  const current = row.id === bookedReminderKey(kind, row.oppId, row.memberId, meeting.revision)
    && bookedReminderWindow(kind, now, start) && venueCurrent;
  const receipt = current ? await currentBookingReceipt(tx, row.app, row.oppId, row.memberId, meeting.revision, meeting.lane) : undefined;
  switch (queuedReminderClaim(current, !!receipt && receivedBookingNotice(receipt, now),
    !!receipt && bookingNoticePending(receipt.status, receipt.gateway_reply))) {
    case "SendReminder": return { ok: true };
    case "WaitForBookingNotice": {
      const cutoff = start - (kind === "day-before-reminder" ? dayBeforeReminderEndMs : 0);
      return { ok: false, reason: "booking_notice_pending", retryAt: Math.min(now + bookingNoticeRetryMs, cutoff) };
    }
    default: return refused;
  }
}

async function meetingFeedbackAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<ClaimCheck> {
  const refused = { ok: false, reason: "meeting_feedback_changed" } as const;
  if (!row.memberId || !row.oppId || row.kind !== "transactional") return refused;
  // An accepted seat can receive a prompt while attendance is still open.
  // The console records attendance only after settlement.
  const [meeting] = await tx<{ meeting_at: Date | null; revision: number; lane: string | null; work_intro: boolean; followup_due_at: number | null; open: boolean; accepted: boolean }[]>`select
      opp.meeting_at,coalesce(schedule."scheduleRevision",0) as revision,schedule.lane,
      schedule."workIntro" is not null as work_intro,(schedule."workIntro"->>'followupDueAt')::double precision as followup_due_at,
      (opp.state='COMPLETED' and schedule.stage='done' and not coalesce(schedule.finalized,false)
        and not coalesce(schedule."feedbackFrom" ? ${row.memberId},false)) as open,
      (seat.role='participant' and coalesce(schedule.status @> jsonb_build_array(jsonb_build_array(msg.member_id,'yes'::text)),false)) as accepted
    from network.messages msg
    join network.opportunities opp on opp.app_id=msg.app_id and opp.id=msg.opportunity_id
    join network.participations seat on seat.app_id=msg.app_id and seat.opportunity_id=opp.id and seat.member_id=msg.member_id
    join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    join lateral jsonb_to_recordset(saved.state->'opps') as schedule(id text,"scheduleRevision" int,lane text,stage text,
      finalized boolean,"feedbackFrom" jsonb,status jsonb,"workIntro" jsonb) on schedule.id=opp.id
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId} and msg.opportunity_id=${row.oppId}
      and msg.direction='outbound' and msg.type='feedback_request' and msg.body=${row.text}`;
  if (!meeting?.meeting_at) return refused;
  const start = meeting.work_intro ? meeting.followup_due_at ?? meeting.meeting_at.getTime() : meeting.meeting_at.getTime();
  const elapsed = now - start;
  const exact = row.id === meetingFeedbackKey(row.oppId, row.memberId, meeting.revision);
  const receipt = meeting.open && meeting.accepted && exact && feedbackClaimWindow(meeting.work_intro, elapsed)
    ? await currentBookingReceipt(tx, row.app, row.oppId, row.memberId, meeting.revision, meeting.lane) : undefined;
  switch (queuedMeetingFeedbackClaim(meeting.open, meeting.accepted, exact, meeting.work_intro, elapsed,
    !!receipt && receivedBookingNotice(receipt, now), !!receipt && bookingNoticeReceiptMayArrive(receipt.status, receipt.gateway_reply))) {
    case "SendMeetingFeedback": return { ok: true };
    case "WaitForMeetingBookingReceipt":
      return { ok: false, reason: "booking_notice_pending", retryAt: Math.min(now + bookingNoticeRetryMs, start + settlementDelayMs) };
    default: return refused;
  }
}

type QueuedProbe = Parameters<typeof effectiveParticipation>[0] & {
  type: string | null;
  category: string | null;
  prefs: { categoriesOptIn?: unknown; romanceOptIn?: unknown } | null;
  exact_message: boolean | null;
};

type StoredPlanProbe = {
  stage: string | null; review: StoredReview | null;
  review_revision: number;
  pending_seat: boolean | null; probe_deadline: number | null;
  activity_window: plans.StatedWindows["windows"][number] | null; stated: plans.StatedWindows | null;
  reviewed_offer: boolean; partner: boolean | null; invited: MemberId[] | null;
  reviewed_options: plans.Plan["reviewedOptions"] | null; offered: TimeOption[] | null;
  pending_delivery: boolean | null; peer_id: MemberId | null; peer_stated: plans.StatedWindows | null;
  first_answer: string | null; first_picks: number[] | null; first_offered: TimeOption[] | null;
  recipient_booked_starts: number[] | null; peer_booked_starts: number[] | null;
};

const sameTimeOption = (left: TimeOption, right: TimeOption): boolean =>
  left.key === right.key && left.start === right.start && left.end === right.end && left.label === right.label;

type ClaimPresence = Map<MemberId, { homeCity: City; rows: Presence[] }>;

async function claimPresence(tx: SQL, app: string, memberIds: readonly MemberId[]): Promise<ClaimPresence> {
  const ids = [...new Set(memberIds)];
  const [members, presence] = await Promise.all([
    tx<{ id: string; home_city: string }[]>`select id, home_city from network.members where app_id=${app} and id in ${tx(ids)}`,
    tx`select member_id, city, type, areas, from_at, to_at from network.presence where app_id=${app} and member_id in ${tx(ids)}`,
  ]);
  const out: ClaimPresence = new Map();
  for (const member of members) if (isCity(member.home_city)) out.set(member.id, { homeCity: member.home_city, rows: [] });
  for (const row of presence) out.get(row.member_id)?.rows.push(presenceOf(row));
  return out;
}

function claimPresent(presence: ClaimPresence, id: MemberId, from: number, to: number, city: City): boolean {
  const member = presence.get(id);
  return presentFor(member, member?.rows ?? [], from, to, city);
}

const previousPlanProbePrefix = "friends-plan-probe:";
const planProbeKeyForComparison = (id: string) => id.startsWith(previousPlanProbePrefix)
  ? friendPlanProbeDeliveryPrefix + id.slice(previousPlanProbePrefix.length) : id;

/** A previously rendered offer can only go out with the exact, still-permitted choices. */
function reviewedFriendPlanProbe(current: StoredPlanProbe, row: QueueRow, exactMessage: boolean, now: number, city: City, slotPresent: (slot: { start: number; end: number }) => boolean): RecipientCheck {
  const refused = { ok: false, reason: "plan_probe_changed" } as const;
  const invited = Array.isArray(current.invited) ? current.invited : [];
  const [first, second] = invited;
  const selected = row.memberId === first ? undefined : Array.isArray(current.first_picks) ? current.first_picks : [];
  const reviewed = current.reviewed_options;
  const offered = current.offered;
  if (!exactMessage || !row.oppId || !row.memberId || planProbeKeyForComparison(row.id) !== friendshipPlanProbeDeliveryKey(row.oppId, current.review_revision, row.memberId)
    || !isFriendshipDomain(row.app) || current.stage !== "probing" || current.partner !== true
    || invited.length !== 2 || !first || !second || first === second || !current.pending_delivery
    || (row.memberId !== first && row.memberId !== second) || !current.peer_id
    || !Array.isArray(reviewed) || !Array.isArray(offered) || !offered.length) return refused;
  if (selected !== undefined && current.first_answer !== "yes") return refused;
  const picks = selected === undefined ? undefined
    : (Array.isArray(current.first_offered) ? current.first_offered : []).filter(option => selected.includes(option.start));
  const allowed = friendshipPlanOfferedWindows(reviewed, picks, slot => slot.start > now
    && plans.planWindowMatchesStated(current.stated ?? undefined, slot, now)
    && plans.planWindowMatchesStated(current.peer_stated ?? undefined, slot, now)
    && !bookedNear(current.recipient_booked_starts, slot.start)
    && !bookedNear(current.peer_booked_starts, slot.start)
    && slotPresent(slot));
  const currentOptions = friendshipPlanTimeOptions(reviewed, allowed, tzForCity(city));
  let reviewedIndex = -1;
  for (const option of offered) {
    const index = currentOptions.findIndex(candidate => sameTimeOption(candidate, option));
    if (index <= reviewedIndex) return { ok: false, reason: "plan_availability_changed" };
    reviewedIndex = index;
  }
  return { ok: true };
}

/** Recheck the exact engine question under the current runtime and recipient locks. */
async function engineQuestionAdmission(tx: SQL, row: QueueRow, runtimeId: string, now: number): Promise<RecipientCheck> {
  const refused = { ok: false, reason: "engine_question_changed" } as const;
  if (!row.memberId || (row.kind !== "proactive" && row.kind !== "transactional")) return refused;
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const [question] = await tx<(Parameters<typeof effectiveParticipation>[0] & AdmissionAuthorityRow & StoredFlagColumns & {
    awaited_id: string | null; asked_at: number | null; only_when_asked: boolean | null;
  })[]>`select current.awaiting->>'engineQuestionDeliveryId' as awaited_id, current."openAskAt" as asked_at,
      current."onlyWhenAsked" as only_when_asked, a.age as matching_age,
      ((member.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing,
      ${birthColumns(tx)}, a.minor_signal_at, a.banned, a.staff_held, a.report_held,
      current.minor, current."minorSignal", current."minorReported", current."ageConflict", current."ageUnknown", current."minorClearedAt",
      member.participation_state, member.participation_window, member.opted_out
    from network.messages msg
    join network.members member on member.app_id=msg.app_id and member.id=msg.member_id
    join platform.matching_ages a on a.app_id=member.app_id and a.member_id=member.id
    left join platform.people p on p.id=member.person_id
    join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    join lateral jsonb_to_recordset(saved.state->'members') as current(id text,stage text,
      minor boolean,"minorSignal" boolean,"minorReported" boolean,"ageConflict" boolean,"ageUnknown" boolean,"minorClearedAt" float8,
      awaiting jsonb,"openAskAt" double precision,"onlyWhenAsked" boolean) on current.id=member.id
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId} and msg.direction='outbound'
      and msg.type='question' and msg.body=${row.text} and current.stage='active' and current.awaiting->>'kind'='interview'
      and member.account_status='active' and not member.opted_out`;
  if (!question) return refused;
  const eligible = admissionAuthorityAllowed(question, storedFlagsOf(question), now) && !question.only_when_asked
    && effectiveParticipation(question, now).state !== "paused";
  return queuedEngineQuestionAllowed(question.awaited_id === row.id, eligible, question.asked_at ?? -1, now) ? { ok: true } : refused;
}

/** Called after the queue locks the member row that owns these settings. */
async function probeAdmission(tx: SQL, row: QueueRow, rt: NetworkRuntime, now: number): Promise<RecipientCheck> {
  const reviewedKey = planProbeKeyForComparison(row.id).startsWith(friendPlanProbeDeliveryPrefix);
  const refused = { ok: false, reason: "plan_probe_changed" } as const;
  if (!row.memberId) return reviewedKey ? refused : { ok: true };
  if (row.kind !== "proactive") {
    if (reviewedKey) return refused;
    const roster = await queuedProbeRosterAdmission(tx, row, rt.pg.id);
    if (!roster.ok || !row.oppId) return roster;
    const [probe] = await tx<{ type: string | null }[]>`select type from network.messages
      where app_id=${row.app} and id=${row.id} and member_id=${row.memberId} and direction='outbound'`;
    if (probe?.type !== "probe") return roster;
    const presence = await claimPresence(tx, row.app, [row.memberId]);
    const city = isCity(rt.city) ? rt.city : "nyc";
    return probeAvailability(claimPresent(presence, row.memberId, now, now + 6 * DAY, city), false) === "ParticipantAway"
      ? { ok: false, reason: "participant_away" } : roster;
  }
  const [probe] = await tx<QueuedProbe[]>`select msg.type,opp.category,member.prefs,member.participation_state,member.participation_window,member.opted_out,
      (msg.opportunity_id=${row.oppId ?? null} and msg.body=${row.text}) as exact_message
    from network.messages msg join network.members member on member.app_id=msg.app_id and member.id=msg.member_id
    left join network.opportunities opp on opp.app_id=msg.app_id and opp.id=msg.opportunity_id and opp.id=${row.oppId ?? null}
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId} and msg.direction='outbound'`;
  if (reviewedKey && probe?.type !== "plan_probe") return refused;
  if (probe?.type !== "probe" && probe?.type !== "plan_probe") return { ok: true };
  const paused = effectiveParticipation(probe, now).state === "paused";
  const categories = probe.prefs?.categoriesOptIn;
  const categoryAllowed = probe.category !== null && Array.isArray(categories) && categories.includes(probe.category)
    && (probe.category !== "romance" || probe.prefs?.romanceOptIn === true);
  if (queuedProbePolicy(true, paused, categoryAllowed) !== "Proceed") return { ok: false, reason: "matching_settings_changed" };
  const city = isCity(rt.city) ? rt.city : "nyc";
  if (probe.type !== "plan_probe") {
    const presence = await claimPresence(tx, row.app, [row.memberId]);
    if (probeAvailability(claimPresent(presence, row.memberId, now, now + 6 * DAY, city), false) === "ParticipantAway") {
      return { ok: false, reason: "participant_away" };
    }
    return queuedProbeRosterAdmission(tx, row, rt.pg.id);
  }

  // lockPeerOpportunityContact already shares the exact runtime row against
  // updates to either the plan or the recipient's check-in state.
  const [current] = await tx<StoredPlanProbe[]>`select plan.stage, plan.review,
      case when jsonb_typeof(plan.review->'rerolls')='array' then jsonb_array_length(plan.review->'rerolls') else 0 end as review_revision,
      plan."planRun"->'answers'->>${row.memberId}::text='pending' as pending_seat,
      (plan.plan->>'probeDeadline')::double precision as probe_deadline, plan.plan->'window' as activity_window, member.stated,
      plan.plan ? 'reviewedOptions' as reviewed_offer, plan.plan->'partner'='true'::jsonb as partner, plan.plan->'invited' as invited,
      plan.plan->'reviewedOptions' as reviewed_options, plan.offered->${row.memberId}::text as offered,
      (member.awaiting->>'kind'='probe' and member.awaiting->>'oppId'=plan.id and member.awaiting->>'probeReceiptId'=${row.id}) as pending_delivery,
      peer.id as peer_id, peer.stated as peer_stated, plan."planRun"->'answers'->>(plan.plan->'invited'->>0) as first_answer,
      plan.picks->(plan.plan->'invited'->>0) as first_picks, plan.offered->(plan.plan->'invited'->>0) as first_offered,
      (select coalesce(jsonb_agg((booked->>'meetingAt')::double precision), '[]'::jsonb)
        from jsonb_array_elements(saved.state->'opps') booked
        where booked->>'id' <> plan.id and booked->>'stage' = 'scheduled' and booked ? 'meetingAt'
          and coalesce(booked->'workIntro'->>'channel', 'ScheduledVideo') = 'ScheduledVideo'
          and jsonb_typeof(booked->'status') = 'array'
          and exists (select 1 from jsonb_array_elements(booked->'status') st where st->>0 = member.id and st->>1 = 'yes')) as recipient_booked_starts,
      (select coalesce(jsonb_agg((booked->>'meetingAt')::double precision), '[]'::jsonb)
        from jsonb_array_elements(saved.state->'opps') booked
        where booked->>'id' <> plan.id and booked->>'stage' = 'scheduled' and booked ? 'meetingAt'
          and coalesce(booked->'workIntro'->>'channel', 'ScheduledVideo') = 'ScheduledVideo'
          and jsonb_typeof(booked->'status') = 'array'
          and exists (select 1 from jsonb_array_elements(booked->'status') st where st->>0 = peer.id and st->>1 = 'yes')) as peer_booked_starts
    from network.network_state saved
    join lateral jsonb_to_recordset(saved.state->'opps') as plan(id text,stage text,review jsonb,"planRun" jsonb,plan jsonb,offered jsonb,picks jsonb) on plan.id=${row.oppId ?? null}
    join lateral jsonb_to_recordset(saved.state->'members') as member(id text,stated jsonb,awaiting jsonb) on member.id=${row.memberId}
    left join lateral jsonb_to_recordset(case when plan.plan ? 'reviewedOptions' then saved.state->'members' else '[]'::jsonb end)
      as peer(id text,stated jsonb) on peer.id=case when member.id=plan.plan->'invited'->>0 then plan.plan->'invited'->>1 else plan.plan->'invited'->>0 end
    where saved.app_id=${row.app} and saved.id=${rt.pg.id}`;
  if (!current?.stage || !current.activity_window || current.probe_deadline === null) return refused;
  const laneOpen = rt.net.planProbeWindowOpen(current.stage, { window: current.activity_window, probeDeadline: current.probe_deadline }, now);
  if (!queuedPlanProbeAllowed(reviewApproved(current.review ?? undefined), current.pending_seat === true, laneOpen)) {
    return refused;
  }
  if (current.reviewed_offer || reviewedKey) {
    if (!reviewedKey || !current.reviewed_offer) return refused;
    const presence = await claimPresence(tx, row.app, [row.memberId, ...(current.peer_id ? [current.peer_id] : [])]);
    return reviewedFriendPlanProbe(current, row, probe.exact_message === true, now, city,
      slot => claimPresent(presence, row.memberId!, now, now + 1, city)
        && claimPresent(presence, row.memberId!, slot.start, slot.end, city)
        && (!current.peer_id || claimPresent(presence, current.peer_id, slot.start, slot.end, city)));
  }
  const presence = await claimPresence(tx, row.app, [row.memberId]);
  if (!claimPresent(presence, row.memberId, now, now + 1, city)
    || !claimPresent(presence, row.memberId, current.activity_window.start, current.activity_window.end, city)) {
    return { ok: false, reason: "plan_availability_changed" };
  }
  return plans.planWindowMatchesStated(current.stated ?? undefined, current.activity_window, now)
    ? { ok: true } : { ok: false, reason: "plan_availability_changed" };
}

/** Recheck the reviewed replacement and its still-pending probe under the runtime state lock. */
async function replacementProbeAdmission(tx: SQL, row: QueueRow, rt: NetworkRuntime, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "replacement_changed" };
  if (row.kind !== "proactive" || !row.oppId || !row.memberId || row.id !== replacementProbeKey(row.oppId, row.memberId)) return refused;
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state saved
    join network.messages msg on msg.app_id=saved.app_id and msg.id=${row.id}
    where saved.app_id=${row.app} and saved.id=${rt.pg.id} and msg.opportunity_id=${row.oppId} and msg.member_id=${row.memberId}
      and msg.type='plan_probe' and msg.direction='outbound' and msg.body=${row.text}`;
  const replacement = saved?.state.opps.find(o => o.id === row.oppId);
  if (!replacement?.replacementFor || !replacement.plan) return refused;
  const source = saved?.state.opps.find(o => o.id === replacement.replacementFor);
  const sourceClosed = source?.stage === "closed" && source.closedFrom === "scheduled" && source.closedReason === "participant dropped";
  const run = replacement.planRun;
  const pending = replacement.stage === "probing" && reviewApproved(replacement.review)
    && run?.stage === "probing" && replacement.participants.includes(row.memberId) && run.answers[row.memberId] === "pending"
    && replacement.participants.every(id => run.answers[id] === "pending" || run.answers[id] === "yes");
  if (!recoveryPlanCanProceed(sourceClosed, pending, now < replacement.plan.probeDeadline)) return refused;
  return probeAdmission(tx, row, rt, now);
}

/** One message the Network sent in a unit of work. `id` is the Network's idempotency key and the network.messages id. */
export interface Outbound {
  id: string;
  memberId: MemberId;
  /** The member's address (E.164 or Apple ID email) from the address book; undefined when there is none. */
  to?: string;
  body: string;
  /** HTTPS links to attachments (a photo). */
  mediaUrls?: string[];
  invitationJoins?: readonly MemberId[];
  bookingRoster?: readonly MemberId[];
  /** reply: an answer to the member's own message; compliance: STOP/HELP confirmations; proactive; transactional: everything else. */
  kind: MessageKind;
  type?: string;
  oppId?: string;
  proactive: boolean;
  system: boolean;
  ts: number;
  acceptedAt?: number;
}

/** Statuses that still wait for delivery (the queue's, and "queued" before the first drain). */
export const WAITING_STATUSES = ["queued", ...WAITING];

/** A message's delivery status now (network.messages.status). `app`: the app of the row (a receipt can be any app's). */
export interface Delivery { id: string; status: string; app?: string; memberId?: string }

export interface ChannelAdapter {
  readonly name: "dry_run" | "blooio" | "eliza_cloud";
  /** The status a send is stored with, in the same transaction as the Network state. */
  readonly storedStatus: string;
  /** Called once by the runtime that owns the adapter (the persisted queue needs its database and checks). */
  attach?(rt: NetworkRuntime): void;
  /**
   * A persisted adapter writes the unit's sends in the save transaction. Returns the status of each send
   * it did not queue (refused, no address). `forgotten`: members the unit forgets (their decline still goes).
   */
  enqueue?(tx: SQL, msgs: Outbound[], forgotten: ReadonlySet<MemberId>): Promise<Map<string, string>>;
  /** Deliver: a dry run returns the statuses of `msgs`; a persisted adapter drains its queue (msgs are already stored). */
  deliver(msgs: Outbound[]): Promise<Delivery[]>;
  /** Retry what waits (quiet hours, held until the member writes back). The service calls it on every tick. Returns changed statuses. */
  flush(): Promise<Delivery[]>;
  /** After a restart: rows a stopped worker held go back to the queue (sent again with the same provider key). */
  recover?(): Promise<number>;
  /** The person wrote (a message or a tapback) on the line: the streak resets and held messages can go. */
  engaged?(address: string): Promise<void>;
  /** A delivery receipt from the provider (any app on the line). */
  status?(u: StatusUpdate): Promise<Delivery | undefined>;
  /** Retention of the line's counters (addresses that are nobody's phone, idle for a day). */
  purge?(): Promise<number>;
  /** A line safety change from the provider. */
  lineSafety?(action: string | undefined, eventType?: string): Promise<void>;
  /**
   * A fixed text to someone who is not a member of this app (the invite-only reply, the join question,
   * an under-age decline, a keyword confirmation). The queue keeps the address and text only until the
   * row ends; the log line has no text. `kind`: "compliance" only for a STOP, HELP, START or leave
   * confirmation and the under-age decline (it skips the opt-out, quiet hours and the caps); "reply" for an answer to the person's
   * own message; "transactional" for a text the Network starts (a staff invite). See README "Direct texts".
   */
  direct(to: string, body: string, id: string, kind: DirectKind): Promise<string>;
}

/** The kinds of a direct text (never "proactive": a direct text is not an introduction or a probe). */
export type DirectKind = Exclude<MessageKind, "proactive">;

const DRY_RUN_LINE = "dry-run";

export class DryRunAdapter implements ChannelAdapter {
  readonly name = "dry_run" as const;
  readonly storedStatus = "dry_run";
  private q?: OutboundQueue;
  constructor(private log: (line: string) => void = console.log) {}
  attach(rt: NetworkRuntime) {
    const provider: ProviderAdapter = { kind: "sim", send: async () => { throw new ChannelSendError("A dry run never sends", "invalid"); } };
    this.q = lineQueue(rt, { provider, clock: rt.clock, line: DRY_RUN_LINE, app: rt.app.id, env: {}, live: () => false, log: this.log });
  }
  get queue(): OutboundQueue {
    if (!this.q) throw new Error("DryRunAdapter is not attached to a network runtime");
    return this.q;
  }
  async deliver(msgs: Outbound[]): Promise<Delivery[]> {
    // The text is in network.messages; the log line never holds it.
    for (const m of msgs) this.log(`[dry-run] ${m.kind} ${m.type ?? "message"} to ${m.memberId}${m.oppId ? ` (${m.oppId})` : ""}, ${m.body.length} chars, id ${m.id}`);
    return msgs.map(m => ({ id: m.id, status: "dry_run" }));
  }
  async flush(): Promise<Delivery[]> { return []; }
  async direct(_to: string, body: string, id: string, kind: DirectKind): Promise<string> {
    this.log(`[dry-run] direct ${kind} message to a non-member, ${body.length} chars, id ${id}`);
    return "dry_run";
  }
}

/** Opportunity stages after which a waiting message about it is stale. */
const CLOSED_STAGES = new Set(["done", "closed"]);

export interface BlooioAdapterOptions {
  provider: ProviderAdapter;
  clock: Clock;
  from?: string;
  app?: string;
  city?: string;
  env?: Record<string, string | undefined>;
  limits?: { perLinePerDay?: number; newChatsPerLinePerDay?: number; perRecipientPerHour?: number; baseBackoffMs?: number; leaseMs?: number };
  log?: (line: string) => void;
}

interface LineQueueOptions {
  provider: ProviderAdapter;
  clock: Clock;
  line: string;
  app: string;
  env: Record<string, string | undefined>;
  live: () => boolean;
  limits?: BlooioAdapterOptions["limits"];
  log: (line: string) => void;
}

function lineQueue(rt: NetworkRuntime, o: LineQueueOptions): OutboundQueue {
  const policy = blooioRecipientPolicy(rt.net, rt.memberOf);
  const leaks = forbiddenProvider(rt.net, to => rt.memberOf(to));
  const num = (k: string) => { const v = Number(o.env[k]); return Number.isFinite(v) && v > 0 ? v : undefined; };
  const checks: AppChecks = {
    live: o.live,
    stale: async row => row.id.startsWith("ntf_") ? !await rt.notificationCurrent(row.id)
      : !!row.oppId && (row.id.startsWith("relay:") ? (rt.net.opps.get(row.oppId)?.stage ?? "closed") === "closed"
        : closedOpportunityRowStale(CLOSED_STAGES.has(rt.net.opps.get(row.oppId)?.stage ?? ""),
          terminalNotice(row) !== undefined || row.id.startsWith(meetingFeedbackPrefix))),
    optedOut: row => rt.optedOut(row.id, row.memberId as MemberId | undefined, row.to),
    privatePayload: row => row.id.startsWith(EXPECTED_INVITATION_PREFIX) || row.id.startsWith("relay:"),
    recipient: (row, agentInitiated) => {
      if (row.id.startsWith(lateArrivalDeliveryPrefix)) {
        const notice = parseLateArrivalDeliveryId(row.id);
        return notice && notice.app === row.app && row.memberId === notice.to && rt.memberOf(row.to) === notice.to
          ? rt.net.recipientPolicy(notice.to, "relay", { about: [notice.from] })
          : { ok: false, reason: "group_late_arrival_changed" };
      }
      if (row.id.startsWith(reengagementDeliveryPrefix)) {
        return row.memberId && rt.memberOf(row.to) === row.memberId
          ? rt.net.recipientPolicy(row.memberId, "reengage", { proactive: true })
          : { ok: false, reason: "reengagement_changed" };
      }
      if (venueBookingNoticeBase(row.id)
        && !rt.net.approvedBookingLink(row.oppId, (row.memberId as MemberId | undefined) ?? rt.memberOf(row.to), row.text, row.id)) {
        return { ok: false, reason: "booking_changed" };
      }
      return !row.memberId && !rt.memberOf(row.to) ? { ok: true }
        : policy(row.to, { kind: row.kind, ...(row.oppId && !terminalNotice(row) ? { briefId: row.oppId } : {}), agentInitiated });
    },
    trustedStaticCompliance: row => {
      if (row.kind !== "compliance") return false;
      const app = row.app === rt.app.id ? rt.app : (isAppId(row.app) ? APPS[row.app] : undefined);
      return !!app && isStaticComplianceCopy(app, row.text);
    },
    leaks: async row => {
      if (row.kind === "compliance" && row.app === rt.app.id && isStaticComplianceCopy(rt.app, row.text)) return {};
      const sender = rt.net.relaySenderOf(row.id), recipient = (row.memberId as MemberId | undefined) ?? rt.memberOf(row.to);
      const base = sender && recipient ? rt.net.leakSources([recipient], [sender]) : leaks(row.to);
      const digestLink = row.id.startsWith("ntf_") ? await rt.notificationHandoffUrl(row.id, row.text) : undefined;
      if (digestLink) return { ...base, contactAllow: [digestLink] };
      const inviteLink = row.id.startsWith(EXPECTED_INVITATION_PREFIX) && row.text.split("\n")[1];
      if (inviteLink && isMemberInvitationLink(rt.app, inviteLink)) return { ...base, contactAllow: [inviteLink] };
      const from = rt.net.relayContactShareFrom(row.id), number = from && rt.addressOf(from);
      const venueAddress = rt.net.publicMeetupVenueAddress(row.oppId, row.text);
      const bookingLinks = row.kind === "reply" || row.kind === "transactional"
        ? rt.net.approvedBookingLinks(row.oppId, recipient, row.text, row.id) : [];
      const coldStartLinks = row.id.startsWith("coldstart:")
        ? await rt.approvedColdStartLinks(row.id, recipient, row.text) : [];
      const contactAllow = [...new Set([...bookingLinks, ...coldStartLinks])];
      const allow = [...(number ? [number] : []), ...(venueAddress ? [venueAddress] : [])];
      return {
        ...base,
        ...(allow.length ? { allow } : {}),
        ...(contactAllow.length ? { contactAllow } : {}),
      };
    },
    lockAdmission: async (row, tx) => {
      if (!(await rt.stateCurrent(tx))) return false;
      if (isLoveDomain(row.app) && row.oppId) await rt.lockLovePairAdmission(tx, row);
      if (row.oppId) await lockPublicEventContact(tx, row, rt.pg.id);
      if (row.id.startsWith(monthlyGatheringInvitePrefix)) await lockGatheringAdmission(tx, rt.app.id, rt.pg.id, row);
      if (row.id.startsWith(monthlyGatheringNoticePrefix)) await lockGatheringNoticeAdmission(tx, rt.app.id, rt.pg.id, row);
      if (row.oppId?.startsWith(gatheringRepeatOppPrefix)) await rt.lockGatheringRepeatClaim(tx, row.oppId);
      if (row.id.startsWith("home-help-consent:")) await rt.lockHomeHelpConsentAdmission(tx, row.id, row.memberId);
      if (row.oppId && row.memberId) await lockPeerOpportunityContact(tx, row.app, rt.pg.id, row.memberId, row.id);
      return true;
    },
    admit: async (row, tx) => {
      if (row.id.startsWith("ntf_")) {
        return await rt.notificationClaimCurrent(tx, row) ? { ok: true } : { ok: false, reason: "notification_obsolete" };
      }
      if (isLoveDomain(row.app) && row.oppId) {
        const authority = await rt.lovePairAdmission(tx, row);
        if (!authority.ok) return authority;
      }
      if (isCareerDomain(row.app) && row.oppId) {
        const authority = await rt.careerHireAdmission(tx, row);
        if (!authority.ok) return authority;
      }
      if (row.id.startsWith(monthlyGatheringInvitePrefix)) return rt.gatheringInvitationAdmission(tx, row);
      if (row.id.startsWith(monthlyGatheringNoticePrefix)) return rt.gatheringNoticeAdmission(tx, row);
      if (row.oppId?.startsWith(gatheringRepeatOppPrefix) && !await rt.gatheringRepeatClaim(tx, row)) return { ok: false, reason: "gathering_repeat_changed" };
      if (row.oppId) {
        const event = await publicEventContactAdmission(tx, row, rt.pg.id, rt.city, o.clock.now());
        if (!event.ok) return event;
      }
      if (row.oppId && row.memberId && await peerOpportunityContactRestricted(tx, row.app, row.memberId, [row.id], o.clock.now())) {
        return { ok: false, reason: "opportunity_roster_blocked" };
      }
      if ((row.oppId || venueBookingNoticeBase(row.id)) && await originalBookingNoticeStale(tx, row.app, rt.pg.id, [row.id], o.clock, row)) return { ok: false, reason: "booking_changed" };
      if (row.id.startsWith(RESCHEDULE_QUEUE_PREFIX)) return rescheduleAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(retryFoundPrefix)) return retryFoundAdmission(tx, row, rt.pg.id);
      if (row.id.startsWith(workBouncePrefix)) return workBounceAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(crewFormedPrefix)) return crewFormedAdmission(tx, row, rt.pg.id);
      if (row.id.startsWith(noneYetPrefix)) return noneYetAdmission(tx, row, rt.pg.id);
      if (row.id.startsWith(standingRenewalPrefix)) return standingRenewalAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(emptyIntentPrefix)) return emptyIntentAdmission(tx, row, rt, o.clock.now());
      if (row.id.startsWith(interruptionFeedbackPrefix)) return interruptionSurveyAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(reengagementDeliveryPrefix)) return reengagementAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(weeklyCheckinDeliveryPrefix)) return weeklyCheckinAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(crewOfferDeliveryPrefix)) return crewOfferAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(meetupPivotDeliveryPrefix)) return backupPivotNoticeAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(waitingNoticeDeliveryPrefix)) return waitingNoticeAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(noShowPingDeliveryPrefix)) return noShowPingAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(arrivalRelayDeliveryPrefix)) return arrivalRelayAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(replacementProbePrefix)) return replacementProbeAdmission(tx, row, rt, o.clock.now());
      if (row.id.startsWith("relay:")) return rt.relayAdmission(tx, row);
      if (row.id.startsWith(lateArrivalDeliveryPrefix)) return rt.groupLateArrivalAdmission(tx, row);
      if (row.id.startsWith(cofounderDeliveryIdPrefix)) {
        const authority = await rt.cofounderAdmission(tx, row);
        const prefix = `${cofounderDeliveryIdPrefix}reveal:`;
        if (authority.ok && row.id.startsWith(`${prefix}${VENUE_SWAP_PREFIX}`)) return venueSwapNoticeAdmission(tx, row, rt.pg.id);
        if (!authority.ok || !row.id.startsWith(`${prefix}${RESCHEDULE_QUEUE_PREFIX}`)) return authority;
        return rescheduleAdmission(tx, { ...row, id: row.id.slice(prefix.length) }, rt.pg.id, o.clock.now());
      }
      if (row.id.startsWith("invite-notice:")) return await rt.invitationNoticeAdmission(tx, row.id, row.memberId)
        ? { ok: true } : { ok: false, reason: "invitation_notice_changed" };
      if (row.id.startsWith("home-help-consent:")) return await rt.homeHelpConsentAdmission(tx, row)
        ? { ok: true } : { ok: false, reason: "home_help_consent_changed" };
      if (row.id.startsWith(EXPECTED_INVITATION_PREFIX)) return !row.memberId && row.kind === "transactional" && await rt.expectedInvitationAdmission(tx, row)
        ? { ok: true } : { ok: false, reason: "expected_invitation_changed" };
      if (row.id.startsWith(bookedDropNoticePrefix)) return dropNoticeAdmission(tx, row, rt.pg.id, o.clock.now());
      const notice = terminalNotice(row);
      if (notice) return releaseAdmission(tx, row, notice, rt.pg.id, o.clock.now());
      if (row.id.startsWith(bookedCancellationPrefix)) return { ok: false, reason: "opportunity_release_changed" };
      const reminder = bookedReminderKind(row.id);
      if (reminder) return bookedReminderAdmission(tx, row, reminder, rt.pg.id, o.clock.now());
      if (row.id.startsWith(meetingFeedbackPrefix)) return meetingFeedbackAdmission(tx, row, rt.pg.id, o.clock.now());
      if (row.id.startsWith(engineQuestionDeliveryPrefix)) return engineQuestionAdmission(tx, row, rt.pg.id, o.clock.now());
      const venueSwap = await venueSwapNoticeAdmission(tx, row, rt.pg.id);
      if (!venueSwap.ok) return venueSwap;
      const backupPivot = await backupPivotNoticeAdmission(tx, row, rt.pg.id, o.clock.now());
      if (!backupPivot.ok) return backupPivot;
      const waitingNotice = await waitingNoticeAdmission(tx, row, rt.pg.id, o.clock.now());
      if (!waitingNotice.ok) return waitingNotice;
      const noShowPing = await noShowPingAdmission(tx, row, rt.pg.id, o.clock.now());
      if (!noShowPing.ok) return noShowPing;
      return probeAdmission(tx, row, rt, o.clock.now());
    },
    claimed: async (row, tx) => {
      if (row.id.startsWith(EXPECTED_INVITATION_PREFIX)) await rt.expectedInvitationClaimed(tx, row);
    },
    capTake: row => rt.capTake(row.id, row.memberId as MemberId),
    capRelease: row => rt.capRelease(row.id),
  };
  const admitStored = checks.admit!;
  checks.admit = async (row, tx) => {
    const decision = await admitStored(row, tx);
    return decision.ok && !await rt.view.isCurrent(tx) ? { ok: false, reason: "network_state_changed", retryAt: o.clock.now() } : decision;
  };
  return new OutboundQueue({
    sql: rt.db, clock: o.clock, provider: o.provider, line: o.line, app: o.app, network: rt.id, checks, instance: rt.instance,
    recipientWindowKey: rt.outboundRecipientKey,
    perLinePerDay: num("BLOOIO_LINE_DAILY_CAP"), newChatsPerLinePerDay: num("BLOOIO_LINE_NEW_CHATS_PER_DAY"), ...o.limits, leakAllow: OWN_DOMAINS,
    onAlert: (id, why) => o.log(`[blooio] alert ${why} on ${id} (${o.app})`),
  });
}

export class BlooioAdapter implements ChannelAdapter {
  readonly name: ChannelAdapter["name"] = "blooio";
  readonly storedStatus = "queued";
  readonly app: string;
  private readonly env: Record<string, string | undefined>;
  private readonly log: (line: string) => void;
  private readonly city: string;
  private q?: OutboundQueue;
  private rt?: NetworkRuntime;

  constructor(private readonly o: BlooioAdapterOptions) {
    this.env = o.env ?? process.env;
    this.log = o.log ?? console.log;
    this.app = o.app ?? "ntwrk";
    this.city = o.city ?? "nyc";
    if (!o.from) throw new Error("the Blooio adapter needs the sending line (BLOOIO_FROM)");
  }

  get queue(): OutboundQueue {
    if (!this.q) throw new Error("BlooioAdapter is not attached to a network runtime");
    return this.q;
  }

  attach(rt: NetworkRuntime) {
    this.rt = rt;
    this.q = lineQueue(rt, { provider: this.o.provider, clock: this.o.clock, line: this.o.from!, app: this.app, env: this.env,
      live: () => true, limits: this.o.limits, log: this.log });
  }

  async enqueue(tx: SQL, msgs: Outbound[], forgotten: ReadonlySet<MemberId>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const go = msgs.filter(m => {
      return m.to ? true : (out.set(m.id, "failed_no_address"), false);
    });
    await this.queue.enqueue(tx, go.map(m => {
      const opp = m.oppId && m.id.startsWith(noShowPingDeliveryPrefix) ? this.rt?.net.opps.get(m.oppId) : undefined;
      const meetup = opp && this.rt?.net.meetups.getMeetup(opp.id);
      const admissionContextHash = meetup && opp?.stage === "scheduled" && opp.meetingAt === meetup.startMs
        && m.id === noShowPingDeliveryKey(opp.id, m.memberId, opp.scheduleRevision)
        ? noShowPingContextHash(m.id, meetup) : undefined;
      return {
        // A member the unit forgets gets the one decline as a text to a non-member: nothing about them is kept.
        id: m.id, ...(forgotten.has(m.memberId) ? {} : { memberId: m.memberId }), to: m.to!, kind: m.kind, text: m.body,
        ...(m.mediaUrls?.length ? { mediaUrls: m.mediaUrls } : {}), ...(m.oppId ? { oppId: m.oppId } : {}), city: this.city,
        ...(admissionContextHash && !forgotten.has(m.memberId) ? { admissionContextHash } : {}),
      };
    }));
    return out;
  }

  async deliver(_msgs: Outbound[]): Promise<Delivery[]> { return this.queue.drain(); }
  async flush(): Promise<Delivery[]> { return []; }
  recover() { return this.queue.recover(); }

  async direct(to: string, body: string, id: string, kind: DirectKind): Promise<string> {
    await this.queue.enqueue(this.queue.sql, [{ id, to, kind, text: body, city: this.city }]);
    await this.rt!.deliver();
    return (await this.queue.statusOf(id)) ?? "failed";
  }

  async engaged(address: string) { await this.queue.inbound(address); }
  purge() { return this.queue.purge(); }
  status(u: StatusUpdate): Promise<Delivery | undefined> { return this.queue.applyStatus(u); }
  lineSafety(action: string | undefined, eventType?: string) { return this.queue.setLineSafety(action, eventType); }
}

export function collectedReplyGuard(adapter: ChannelAdapter): OutboundQueue {
  if (adapter instanceof BlooioAdapter || adapter instanceof DryRunAdapter) return adapter.queue;
  throw new Error(`The ${adapter.name} adapter has no line queue for collected replies`);
}
