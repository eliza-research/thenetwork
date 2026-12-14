// One network ('<app>:<city>') inside the production service (service.ts holds one runtime per row
// of platform.networks). What a runtime does:
//  - Every unit of work (a tick, an inbound message, a staff action) runs under this network's own
//    PgStore advisory lock (key network-tick-<app>:<city>), loads the newest stored state and a fresh
//    snapshot of this app's rows, and saves after. A slow network never blocks another one.
//  - Every query on a network table runs in a transaction with `set_config('app.app_id', <app>, true)`
//    (scoped()), so the service works under the network_service role, whose row-level security shows
//    one app per transaction (audit network-service-M1). Every row also names its app explicitly.
//  - What a unit produced (messages, events, blocks, engine runs, network capital events, opt-outs, a
//    forget) is written in the same transaction as the Network state. With the Blooio adapter the sends
//    go into the persisted queue (platform.outbound) in that transaction too, and the queue delivers
//    after the commit, checking the platform consent ledger, the member's opt-out and the person cap
//    at send time. The dry-run adapter checks them after the commit and stores "dry_run".
//  - After a restart the state is loaded first, then the queue delivers what waits; rows a stopped
//    worker held go out again with the same provider key; rows past their time (a probe after 24 h,
//    anything after 3 days, an item that closed) are stored as expired and never sent (audit
//    network-service-2).
//  - Nothing here reads another app's rows; the person cap across apps (service.ts) goes through a
//    SECURITY DEFINER function that returns ids only.
import { memberTagSlots } from "./lanes-preferences.ts";
import { canonicalizeLegacyTag, canonicalizeTagInput, CITY_TZ, DAY, HOUR, isBusinessDomain, isCity, isDatingDomain, LeakGuard, timeZoneOf } from "@thenetwork/core";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { calendarBridgeOwnerAllowed, calendarSchedulingPurpose } from "../../core/src/generated/calendarFreeBusy.ts";
import type { CalendarSchedulingObservation, CalendarSchedulingOwner } from "../../core/src/svc/calendar-scheduling.ts";
import { schedulingCalendarMembers, type CalendarSchedulingBridge, type CalendarSchedulingTarget } from "./calendar-scheduling.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import type { City, CityId, Clock, MemberId, ReliabilityEvidence, StructuredTagRecord, VenueFeedbackReport, VenueRecord, WorldSnapshot } from "@thenetwork/core";
import type { RunRecord } from "@thenetwork/core";
import type { InitialInviteReceipt, NetworkContext, SimMessage } from "@thenetwork/core";
import { matchingDisabledByRegistry, startupPlan, tickRepairsProjection, tickRunsFollowup } from "../../core/src/generated/runtimeUnit.ts";
import { legacyIntentReconciliationDue } from "../../core/src/generated/standingIntentManagement.ts";
import { relayConsentStale, relayRecordMayDispatch } from "../../core/src/generated/relayDecision.ts";
import { cofounderBoundIntentCurrent, cofounderDeliveryAllowed, cofounderDeliveryIdPrefix, cofounderIntentEligible, cofounderPairCurrent } from "../../core/src/generated/cofounderDispatch.ts";
import { hireContactAllowed, managerQuestionDeadline, managerQuestionDeliveryCurrent } from "../../core/src/generated/peonHireDispatch.ts";
import { probeResponseMs } from "../../core/src/generated/probeDispatch.ts";
import { slopPairContactAllowed } from "../../core/src/generated/datingRadius.ts";
import { cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { lateArrivalRosterReady, lateArrivalText, lateArrivalWindow } from "../../core/src/generated/groupLateArrival.ts";
import { capitalMeetingCounts } from "../../core/src/generated/capitalLedger.ts";
import { bookingNoticeReceived, canResolveAttendance, feedbackDelayMs, meetingFeedbackCandidate, restoreAttendance, settlementDelayDays, settlementDelayMs } from "../../core/src/generated/meetingSettlement.ts";
import { isLateArrivalPairBooking, parseLateArrivalDeliveryId } from "../src/group-late-arrival.ts";
import { bookedUpdateKey, rescheduleOfferKey, RESCHEDULE_QUEUE_PREFIX } from "../src/rescheduling.ts";
import { standingIntentLive } from "../../core/src/standing-intent.ts";
import { standingEvidenceKey } from "@thenetwork/engine/src/match/standing.ts";
import { buildWorld, localEmbed, resolveConfig, type EngineConfigInput } from "@thenetwork/engine";
import type { DateStandingValidity } from "@thenetwork/engine/src/packs/slop/standing.ts";
import { inviteJoinNoticeLifetimeMs } from "../../core/src/generated/outreachPolicy.ts";
import {
  contextActiveItemCount, contextFacetEligible, contextFacetKept, contextFacetSizeLimit, contextItemLabel, contextMatchItemShown, contextMode, contextSinglePlayer,
  initial as initialContext, step as stepContext, type ContextMode,
} from "../../core/src/generated/sharedContext.ts";
import { bookedReminderKey, bookingNoticeReceiptKey, ConsentNetwork, gatheringRepeatOppPrefix, gatheringRepeatProbeKey, meetingFeedbackKey, pendingSlopIntroductions, presentInCity, presentInNyc, relayDispatchCheck, replacementProbeKey, reviewApproved, reviewStateOf, storedTeenStop, storedCalendarOwnerOptedIn, storedInviteNoticePartyCurrent, storedLateArrivalCurrent, workIntroReady, type ActionResult, type NetworkOptions, type NetworkState, type StoredStandingIntentChange } from "../src/network.ts";
import { interruptionFeedbackKey } from "../src/interruption-feedback.ts";
import { recordReliabilityChange, reliabilityEvidenceMoreRestrictive, type MemberReliabilityChange } from "../src/member-reliability.ts";
import { planProbeReceiptSlot, probeReplyReceiptKey } from "../src/network.ts";
import { appTagFacet } from "../src/apphooks.ts";
import { hireSeatCurrent, readHireEvidence } from "../src/peon-hire-dispatch.ts";
import { lockPeerOpportunityContact } from "./peer-opportunity-admission.ts";
import type { AppliedProfileFactEdit } from "./profile-fact-edits.ts";
import { RELAY_SWAP_TTL_MS, SWAP_WITHDRAWN, type RelayCanonical } from "../src/relay.ts";
import { loadRelayRows, PgStore, runStored, runTick, type NetworkStore } from "../src/store.ts";
import { ContributionHistory, readCapitalChanges, type CapitalChanges } from "./contribution-history.ts";
import { capitalWiring, type CapitalEvent } from "../src/capital.ts";
import type { AppId, AppInfo } from "../../platform/src/apps.ts";
import { applyVenueFeedbackPg, upsertWorkIntro } from "../../platform/src/venue-store.ts";
import { automatedFacetPredicate, birthColumns, effectiveAgeOf, effectiveParticipation, facetOf, intentOf, loadSnapshot, presenceOf, type AgeRow } from "./snapshot.ts";
import { reconcileLegacyIntentRows } from "./standing-intent-reconciliation.ts";
import { appWiring, type AppWiring } from "./packs.ts";
import { collectedReplyGuard, currentBookingReceipt, currentBookingReceipts, DryRunAdapter, WAITING_STATUSES, type ChannelAdapter, type Delivery, type Outbound } from "./channel.ts";
import { normalizeAddress } from "../../blooio/src/phone.ts";
import type { InboundTurn, CollectedReply, AtomicReplyReason } from "./inbox.ts";
import { BOUNDED_HOME_HELP_PROMPT } from "./bounded-home-help-intake.ts";
import { homeHelpNoticeId, lockHomeHelpNoticeRoster } from "./bounded-home-help-delivery.ts";
import { gatheringInvitationAdmission } from "./monthly-gathering-delivery.ts";
import { gatheringNoticeAdmission } from "./monthly-gathering-notices.ts";
import { currentGatheringRepeatSources, gatheringMatchSourceCurrent, lockGatheringMatchSource } from "./monthly-gathering-match-authority.ts";
import { gatheringRepeatContactAllowed } from "../../core/src/generated/gatheringRepeatDelivery.ts";
import type { TurnContext } from "../../core/src/svc/contract.ts";
import { canBeMatched } from "../../core/src/policy.ts";
import { earliestDayKeyOf, latestDayKeyOf } from "../../core/src/birth-date.ts";
import { groupAgeAllowed, teenPartnerAge, teenReady } from "../../core/src/generated/friendIntroAge.ts";
import { teenFriendApp, teenFriendCategory } from "../../core/src/generated/matchLane.ts";
import { personMinorSignalOpen } from "../../core/src/generated/safetyCase.ts";
import { minMemberAge, recordedChatAge } from "../../core/src/generated/memberAge.ts";
import { profileAgeCounts } from "../../core/src/generated/siteEnrollment.ts";
import { lockPersonPhone, lockPersonPhones, PgPeopleStore } from "../../platform/src/pg-store.ts";
import { atomicMemberReplyMatches, collectedReplyMayLeave } from "../../core/src/generated/signedInbox.ts";
import type { RecordedMemberAge } from "../../platform/src/store.ts";
import type { Accounts } from "../../platform/src/accounts.ts";
import type { HeldMemberInvitation, ReferralJoin } from "../../platform/src/invite-links.ts";
import { inviteReviewContactToken, type InviteRelationship, type MemberInviteEvidence, type MemberInviteRequest } from "../src/invitation.ts";
import { outputLeaks } from "../../mcp/src/leaks.ts";
// The Observatory's event shape and run summaries, so the console reads what this writes.
import { eventOf, membersOf, type EventRow } from "../../../apps/observatory/src/events.ts";

import { GATEWAY_WAITING, NOT_SENT, WAITING, type QueueRow, type RecipientCheck, type RecipientWindowKey } from "../../blooio/src/outbound-queue.ts";
import { StateView } from "./state-view.ts";
import { summarizeRun } from "../../../apps/observatory/src/engineCapture.ts";
import type { JobPosting } from "../src/jobs.ts";
import type { GigPosting } from "../src/gigs.ts";
import { JOB_INTENT } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { saveGigPosting, savePosting } from "./postings.ts";
import {
  PgMeetupStore, recordVenueRejection, recordVenueVisit, releaseVenueConcurrentHold, reserveVenueConcurrentHold, upsertMeetupArrival,
  type MeetupArrivalInput, type MemberVenueHistory,
} from "./meetup-store.ts";
import type { CompositeVenueProvider } from "../../platform/src/venue-provider.ts";
import type { ExternalVenueProvider } from "../src/venue-manager.ts";
import type {
  VideoMeetingDispatchRequest,
  VideoMeetingTransport,
  VideoMeetingUpdateRequest,
  WorkEmailDispatchRequest,
  WorkEmailTransport,
} from "./work-comms.ts";

type PendingWorkIntroDispatch =
  | { kind: "email"; req: WorkEmailDispatchRequest }
  | { kind: "video_create"; req: VideoMeetingDispatchRequest }
  | { kind: "video_update"; req: VideoMeetingUpdateRequest };

type Row = Record<string, unknown>;
type TeenPairAvoidance = Parameters<NonNullable<NetworkOptions["onTeenPairAvoid"]>>;
type TeenPairApproval = NonNullable<TeenPairAvoidance[1]>;

class TeenPairApprovalConflict extends Error {
  constructor(readonly approval: TeenPairApproval) {
    super("Teen pair approval is no longer current");
  }
}

interface GatheringRepeatMessage { id: string; opportunity_id: string; type: string; body: string }
interface HireContact { id: string; opportunity_id: string; type: "probe" | "proposal"; body: string }
type SendOutcomeRow = { id: string; member_id: string | null; status: string; sent_at: Date | null; ended_at: Date | null;
  provider_message_id: string | null; in_doubt: boolean | null; last_error: string | null };

/** See refreshSendOutcomes. */
function sendOutcome(row: SendOutcomeRow): "sent" | "not_sent" | undefined {
  if (row.sent_at && /^(accepted|sent|delivered|read)$/.test(row.status)) return "sent";
  const ended = row.ended_at !== null && row.sent_at === null && row.provider_message_id === null && row.in_doubt === false;
  const passing = ["expired", "suppressed_ineligible", "refused_person_cap"].includes(row.status)
    || (row.status === "failed" && !!row.last_error?.startsWith("retryable"));
  return ended && passing ? "not_sent" : undefined;
}

/**
 * The legacy credits: `outbound` counts the Network's sends after the last inbound (a send at the same instant
 * may precede the reset, so it stays counted); `unsolStreak` counts the latest `unsolStreak` unsolicited send
 * times, and a send at one of those times is credited only when every other send at that time cannot be the one.
 */
function legacyStreakCredits(member: NetworkState["members"][number], sends: { at: number; unsent: boolean }[]): { outbound: number; unsol: number } {
  const outbound = Math.min(member.outbound ?? 0, sends.filter(send => send.at > member.lastInbound && send.unsent).length);
  const times = Object.values(member.unsol ?? {}).flat().sort((a, b) => b - a).slice(0, member.unsolStreak ?? 0);
  let unsol = 0;
  for (const at of new Set(times)) {
    const k = times.filter(t => t === at).length;
    const same = sends.filter(send => send.at === at);
    unsol += Math.min(k, Math.max(0, same.filter(send => send.unsent).length - (same.length - k)));
  }
  return { outbound, unsol: Math.min(member.unsolStreak ?? 0, unsol) };
}

interface StoredSendReceipt {
  id: string; member_id: string | null; opportunity_id: string | null; type: string | null;
  outbound_member_id: string | null; status: string; sent_at: Date | null; accepted_at: Date | null;
}
const cofounderRevealDeliveryId = (id: string) => `${cofounderDeliveryIdPrefix}reveal:${id}`;

export type StagedMemberInvitation =
  | { status: "review"; review: HeldMemberInvitation }
  | { status: "issued"; referral: ReferralJoin; url: string; relationship: InviteRelationship;
      evidence: MemberInviteEvidence; at: number; reviewId?: string };

const gatheringPrivateBody = { gathering_rsvp: "Private gathering RSVP", gathering_followup: "Private gathering follow-up" };
const gatheringMessage = (type?: string): type is keyof typeof gatheringPrivateBody => !!type && Object.hasOwn(gatheringPrivateBody, type);
const privateMemberMessage = (type?: string) => type === "bounded_home_help" || type === "profile_fact_edit" || type === "calendar_invite" || type === "inbox_updates" || type === "peon_candidate_search" || gatheringMessage(type) || type?.startsWith("member_invitation") === true;
const privateAtomicRequests: Partial<Record<AtomicReplyReason, string>> = {
  profile_fact_edit: "Private profile fact request.",
  calendar_invite: "Private calendar invite request.",
  peon_candidate_search: "Private job search request.",
  gathering_rsvp: `${gatheringPrivateBody.gathering_rsvp}.`,
  gathering_followup: `${gatheringPrivateBody.gathering_followup}.`,
};

interface BookingMember {
  memberId: MemberId;
  personId: string;
  e164: string;
}

interface BookingConsent {
  opportunityId: string;
  members: readonly BookingMember[];
  confirmed?: readonly MemberId[];
}

/** Maps a Network send to its OutboundQueue MessageKind (SD-475 / spec/models/safety_trust.md outboundKind). */
export function runtimeOutboundKind(reply: boolean, causal: boolean, replyingTo: boolean, safety: boolean, proactive: boolean): "reply" | "safety" | "proactive" | "transactional" {
  return reply && (causal || replyingTo) ? "reply" : safety ? "safety" : proactive ? "proactive" : "transactional";
}

/** What one unit of work produced. Written in the save transaction, then delivered. */
export interface Unit {
  inbound?: Row;
  privateInviteTurn?: true;
  privateHomeHelpTurn?: true;
  atomicReply?: AtomicReplyReason;
  bookingConsent?: BookingConsent;
  memberInvitation?: StagedMemberInvitation;
  standingIntents: StoredStandingIntentChange[];
  legacyIntentState?: NetworkState;
  /** A signed member command prepares its own reply inside the save transaction. */
  memberCommand?: (tx: SQL) => Promise<void>;
  saveProfile?: (tx: SQL) => Promise<void>;
  sends: Outbound[];
  events: EventRow[];
  blocks: [MemberId, MemberId][];
  runs: Row[];
  capital: CapitalEvent[];
  capitalChanges?: CapitalChanges;
  publishMilestones?: () => void;
  optOut: Map<MemberId, boolean>;
  forget: Set<MemberId>;
  collected: Set<string>;
  /** Exact source links for the signed public-event reply with this id. */
  collectedPublicLinks?: Map<string, readonly string[]>;
  /** A signed agent action's receipt (relay-endpoint.ts), completed in this unit's save transaction with its rows. */
  completeAction?: (tx: SQL) => Promise<void>;
  /** peon job postings saved in this unit (a manager's confirmed text, or staff): their rows go in the save transaction. */
  postings: JobPosting[];
  /** peon gig postings saved in this unit: their rows go in the save transaction. */
  gigPostings: GigPosting[];
  /** Structured Tag Graph records extracted in this unit for network.entity_tags. */
  structuredTags: { memberId: MemberId; tags: readonly StructuredTagRecord[] }[];
  ages: StatedAge[];
  minorSignals: { memberId: MemberId; at: number }[];
  teenBars: { memberId: MemberId; reason: "older_than_stated"; at: number }[];
  teenPairs: TeenPairAvoidance[];
  recordedAges?: (RecordedMemberAge & { memberId: MemberId })[];
  venueVisits: { venueId: string; memberId: MemberId; opportunityId: string | null; visitedAt: number; sentiment?: string; issues?: string[]; closedReport?: boolean }[];
  venueClosureReport?: VenueFeedbackReport;
  venueRejections: { venueId: string; memberId: MemberId; reason: string; rejectedAt: number }[];
  venueHolds: { venueId: string; opportunityId: string; headcount: number; windowStart: number; windowEnd: number }[];
  meetupArrivals: MeetupArrivalInput[];
  reliability: (MemberReliabilityChange & { personId: string })[];
  pendingWorkIntros: PendingWorkIntroDispatch[];
  pendingVenueHoldPivots: { oppId: string; failedVenueId: string; backupVenueId: string }[];
}
type StatedAge = { memberId: MemberId; age: number; birthDate?: number };
const newUnit = (): Unit => ({ standingIntents: [], sends: [], events: [], blocks: [], runs: [], capital: [], optOut: new Map(), forget: new Set(), collected: new Set(), postings: [], gigPostings: [], structuredTags: [], ages: [], minorSignals: [], teenBars: [], teenPairs: [], venueVisits: [], venueRejections: [], venueHolds: [], meetupArrivals: [], reliability: [], pendingWorkIntros: [], pendingVenueHoldPivots: [] });

export type LifecycleMilestoneKind =
  | "onboarding_completed"
  | "first_proposal_received"
  | "first_match_accepted"
  | "irl_meeting_confirmed"
  | "second_meetup_retained";

export interface LifecycleMilestoneEvent {
  readonly kind: LifecycleMilestoneKind;
  readonly memberId: MemberId;
  readonly city: string;
  readonly at: number;
  readonly dedupeKey: string;
}

export interface RuntimeHost {
  sql: SQL;
  meetup?: PgMeetupStore;
  venueProvider?: CompositeVenueProvider;
  workEmailTransport?: WorkEmailTransport;
  videoMeetingTransport?: VideoMeetingTransport;
  clock: Clock;
  instance: string;
  log: (line: string) => void;
  conversationNetworkId?(app: AppId, homeCity: string): string | undefined;
  accounts?: Pick<Accounts, "activeMembership" | "lowestAge" | "phoneHash" | "ageRecord" | "projectRecordedAge">;
  readonly outboundRecipientKey: RecipientWindowKey;
  /** Canonical read checks inside an existing admission transaction, without another pool lease. */
  accountsFor?(tx: SQL): Pick<Accounts, "activeMembership" | "lowestAge" | "phoneHash" | "personFor" | "recordBirthDate" | "ageRecord" | "barTeenPool" | "getMemberReliability" | "upsertMemberReliability">;
  inboundTurn?(): InboundTurn | undefined;
  collectReplies?(tx: SQL, replies: CollectedReply[], reason?: AtomicReplyReason): Promise<void>;
  stageMemberInvitation?(rt: NetworkRuntime, request: MemberInviteRequest): StagedMemberInvitation | undefined;
  saveMemberInvitation?(tx: SQL, rt: NetworkRuntime, staged: StagedMemberInvitation): Promise<void>;
  admitExpectedInvitation?(tx: SQL, rt: NetworkRuntime, row: {id: string; to: string; text: string}): Promise<boolean>;
  claimExpectedInvitation?(tx: SQL, rt: NetworkRuntime, row: {id: string; to: string; text: string}): Promise<void>;
  homeHelpNoticeCurrent?(tx: SQL, app: AppInfo, noticeId: string, recipient: MemberId, to: string, body: string): Promise<boolean>;
  homeHelpRecipientStopped?(tx: SQL, app: AppId, memberId: MemberId): Promise<void>;
  /** Proactive sends of this batch the person-level daily cap refuses (ids). Called before delivery. */
  capRefused(rt: NetworkRuntime, batch: Outbound[]): Promise<Set<string>>;
  /** Give back the person-cap slots of sends the adapter refused (they never went out). */
  capRelease?(ids: string[]): Promise<void>;
  /** Sends of this batch to a number the platform consent ledger has opted out of this app (ids). Called before delivery. */
  consentRefused?(rt: NetworkRuntime, batch: Outbound[]): Promise<Set<string>>;
  /** The sends the adapter took (not refused or failed), after their statuses are stored. Errors are logged, never retried. */
  delivered?(rt: NetworkRuntime, sent: Outbound[]): Promise<void>;
  /** The current inbox records still authorize an immutable queued notification. */
  notificationCurrent?(id: string): Promise<boolean>;
  notificationHandoffUrl?(id: string, body: string): Promise<string | undefined>;
  notificationClaimCurrent?(tx: SQL, row: QueueRow): Promise<boolean>;
  /** After a tick that ran on this instance (the review SLA alerts, the weekly bias monitor). Errors are logged; the tick still counts. */
  afterTick?(rt: NetworkRuntime): Promise<void>;
  /** After a committed unit produces adult T3 lifecycle milestones (hashed attribution webhook). */
  onLifecycleMilestone?(rt: NetworkRuntime, event: LifecycleMilestoneEvent): Promise<void>;
}

export interface RuntimeOptions {
  /** '<app>:<city>' (platform.networks.id). */
  id: string;
  app: AppInfo;
  city: string;
  /**
   * The homes whose conversations this network owns (runtimeForHome). Matching stays in the network's
   * own city unless the app's wiring sets its markets: owning a conversation is not a matching market.
   */
  cities: readonly CityId[];
  matchingAllowed: boolean;
  capitalLeversEnabled?: boolean;
  network?: Omit<NetworkOptions, "store" | "onEngineRun" | "app">;
  calendarScheduling?: CalendarSchedulingBridge;
  adapter?: ChannelAdapter | ((net: ConsentNetwork, rt: NetworkRuntime) => ChannelAdapter);
}

export class NetworkRuntime {
  readonly id: string;
  readonly app: AppInfo;
  readonly city: string;
  readonly cities: readonly CityId[];
  readonly net: ConsentNetwork;
  readonly pg: PgStore;
  readonly meetup: PgMeetupStore;
  readonly store: NetworkStore;
  readonly view: StateView;
  readonly adapter: ChannelAdapter;
  readonly capital: ReturnType<typeof capitalWiring>;
  readonly contributions: ContributionHistory;
  private capitalCursor: CapitalChanges["cursor"] = { version: "0", seq: "0" };
  matchingAllowed: boolean;
  /** This app's engine pack, its engine config and its hooks (packs.ts). */
  readonly wiring: AppWiring;
  private readonly engineConfig: EngineConfigInput;
  private readonly calendarScheduling?: CalendarSchedulingBridge;
  private readonly calendarViews = new AsyncLocalStorage<ReadonlyMap<MemberId, CalendarSchedulingObservation>>();
  private snap?: WorldSnapshot;
  private activeVenues: VenueRecord[] = [];
  private memberVenueHistory = new Map<MemberId, MemberVenueHistory>();
  private concurrentHeadcounts: Record<string, number> = {};
  private snapCache?: {
    snap: WorldSnapshot;
    joinedInviteeNames: Map<string, string>;
    addrToMember: Map<string, MemberId>;
    memberToAddr: Map<MemberId, string>;
    memberToEmail: Map<MemberId, string>;
    reliabilityPeople: Map<MemberId, string>;
    pgSnapshot: string;
    clockNow: number;
    validUntil: number;
  };
  private snapDirty = true;
  private joinedInviteeNames = new Map<string, string>();
  private initialInviteReceipts = new Map<string, InitialInviteReceipt>();
  /** Channel outcomes of the sends on members' streaks, and legacy streak credits (refreshSendOutcomes). */
  private sendOutcomes = new Map<string, "sent" | "not_sent">();
  private legacyUnsent = new Map<MemberId, { outbound: number; unsol: number }>();
  private addrToMember = new Map<string, MemberId>();
  private memberToAddr = new Map<MemberId, string>();
  private memberToEmail = new Map<MemberId, string>();
  private reliabilityPeople = new Map<MemberId, string>();
  /** The unit being built. The service adds system sends (keyword confirmations) to it. */
  unit = newUnit();
  /** Sends committed with their state, waiting to be delivered (in commit order). */
  private committed: Outbound[] = [];
  /** Committed observations waiting for their follow-up projection. */
  private recordedAges: (RecordedMemberAge & { memberId: MemberId })[] = [];
  async projectRecordedAges(memberId: MemberId): Promise<void> {
    const accounts = this.host.accounts;
    if (!accounts) return;
    const observations = this.recordedAges.filter(a => a.memberId === memberId);
    this.recordedAges = this.recordedAges.filter(a => a.memberId !== memberId);
    for (const [index, observation] of observations.entries()) {
      try {
        await accounts.projectRecordedAge(observation);
      } catch (error) {
        this.recordedAges.unshift(...observations.slice(index));
        this.host.log("Age projection failed for " + this.id);
        throw error;
      }
    }
  }
  /** Who the inbound message being handled came from: sends to them are direct replies. */
  replyingTo?: MemberId;
  /** Message ids are unique across restarts and instances: `${member}:${time}:${nonce}${seq}`. */
  private readonly nonce = randomUUID().slice(0, 8);
  private seq = 0;
  private pendingWorkIntros: PendingWorkIntroDispatch[] = [];
  private flushingWorkIntros = false;
  private pendingVenueHoldPivots: Array<{ oppId: string; failedVenueId: string; backupVenueId: string }> = [];
  private flushingVenueHoldPivots = false;
  private pendingLifecycleMilestones: LifecycleMilestoneEvent[] = [];
  private flushingLifecycleMilestones = false;
  private coldStartLinks = new Map<string, readonly string[]>();
  lastTick?: { at: number; ran: boolean };

  get outboundRecipientKey(): RecipientWindowKey { return this.host.outboundRecipientKey; }

  constructor(private readonly host: RuntimeHost, o: RuntimeOptions) {
    this.id = o.id; this.app = o.app; this.city = o.city; this.cities = o.cities; this.matchingAllowed = o.matchingAllowed;
    this.contributions = new ContributionHistory(this.app.id);
    this.capital = capitalWiring(undefined, { reader: o.capitalLeversEnabled !== false });
    this.pg = new PgStore(host.sql, o.id);
    this.meetup = host.meetup ?? new PgMeetupStore(host.sql, host.clock);
    this.view = new StateView(o.id);
    this.store = this.serviceStore();
    this.wiring = appWiring(o.app.id, isCity(o.city) ? o.city : "nyc", { venues: () => this.activeVenues });
    this.calendarScheduling = o.network?.calendarFreeBusy ? undefined : o.calendarScheduling;
    const w = this.wiring;
    const engineCities = o.cities.filter((c): c is City => c === o.city && isCity(c));
    this.engineConfig = { cities: engineCities, ...w.engine, ...o.network?.engine };
    const venueProviderAdapter: ExternalVenueProvider | undefined = o.network?.venueProvider ?? (host.venueProvider ? {
      search: async (city, area, nowMs) => {
        const res = await host.venueProvider!.findAndRankVenues({
          city,
          memberAreas: area ? [area] : [],
          members: [],
          startMs: nowMs,
          mode: "date",
          app: this.app.id,
        }, nowMs, { allowExternalSearch: true });
        return res.candidates.map(c => c.venue);
      },
      checkOpen: async (venue, nowMs) => {
        const res = await host.venueProvider!.verifyVenueOpenBeforeRecommend(venue, { appId: this.app.id, nowMs });
        if (res.venue.status === "closed_permanent") return "closed_permanent";
        if (res.venue.status === "closed_temporary") return "closed_temporary";
        return res.ok ? "operational" : "ProviderTemporaryClosed";
      },
    } : undefined);
    this.net = new ConsentNetwork({
      matchingEnabled: false,
      ...(w.pack ? { pack: w.pack } : {}), ...(w.hooks ? { hooks: w.hooks } : {}), ...(w.plansConfig ? { plansConfig: w.plansConfig } : {}), ...(w.plans !== undefined ? { plans: w.plans } : {}),
      ...(this.capital.capital ? { capital: this.capital.capital } : {}),
      ...o.network,
      loadBookingReceipts: notices => this.loadBookingReceipts(notices),
      ...(venueProviderAdapter ? { venueProvider: venueProviderAdapter } : {}),
      workIntroEmailOf: o.network?.workIntroEmailOf ?? (id => this.emailOf(id)),
      ...(host.workEmailTransport ? {
        stageWorkEmail: req => {
          this.unit.pendingWorkIntros.push({ kind: "email", req });
        },
      } : {}),
      ...(host.videoMeetingTransport ? {
        stageVideoMeeting: req => {
          this.unit.pendingWorkIntros.push({ kind: "video_create", req });
        },
        stageVideoMeetingUpdate: req => {
          this.unit.pendingWorkIntros.push({ kind: "video_update", req });
        },
      } : {}),
      onVenueVisit: visit => { this.unit.venueVisits.push(visit); },
      onVenueRejection: rej => { this.unit.venueRejections.push(rej); },
      onMeetupArrival: arrival => { this.unit.meetupArrivals.push(arrival); },
      ...(this.calendarScheduling ? { calendarFreeBusy: scope => scope.app === this.app.id && scope.purpose === calendarSchedulingPurpose ? this.calendarViews.getStore()?.get(scope.memberId) : undefined } : {}),
      engine: this.engineConfig,
      app: o.app, city: o.city, inlineJudge: undefined, store: this.store,
      onEngineRun: (log, proposals, at) => {
        const s = summarizeRun(log, proposals, { at, city: this.city as City, wallMs: Math.round(log.timingsMs.total ?? 0) });
        this.unit.runs.push({ id: this.app.id === "ntwrk" ? s.id : `${this.app.id}.${s.id}`, app_id: this.app.id, at: new Date(at), city: this.city, engine_version: s.engineVersion, proposals: s.proposals, wall_ms: s.wallMs, summary: s });
      },
      onLedger: e => { this.unit.capital.push(e); },
      onReliabilityChange: change => {
        const personId = this.reliabilityPeople.get(change.memberId);
        if (!personId || !this.host.accountsFor) return false;
        this.unit.reliability.push({ ...change, personId });
        return true;
      },
      onAgeStated: (memberId, age, o) => {
        if (profileAgeCounts(o.explicit, o.declined, canBeMatched(age))) {
          this.unit.ages.push({ memberId, age: recordedChatAge(age, this.app.minJoinAge, o.declined), ...(o.birthDate !== undefined ? { birthDate: o.birthDate } : {}) });
        }
      },
      onMinorSignal: memberId => { this.unit.minorSignals.push({ memberId, at: this.clock.now() }); },
      onTeenBar: (memberId, reason) => { this.unit.teenBars.push({ memberId, reason, at: this.clock.now() }); },
      onTeenPairAvoid: (pairs, approval) => { this.unit.teenPairs.push([pairs, approval]); },
      onVenueClosureReport: report => { this.unit.venueClosureReport = report; },
      refreshBookingVenueContext: async (opportunityId, meetingAt, participants) => {
        await this.refresh();
        let catalogCurrent = true;
        try {
          const hydrated = await this.hydrateVenueContext(meetingAt, meetingAt + 2 * HOUR);
          if (this.host.venueProvider && hydrated.venues.length > 0) {
            const top = hydrated.venues.filter(v => v.status === "active").slice(0, 5);
            let verifiedAny = false;
            for (const venue of top) {
              if (!this.host.venueProvider.canVerifyVenue(venue)) continue;
              const check = await this.host.venueProvider.verifyVenueOpenBeforeRecommend(venue, {
                appId: this.app.id,
                nowMs: this.clock.now(),
                startMs: meetingAt,
                maxProviderCalls: 1,
              }).catch(() => undefined);
              if (check?.verifiedViaProvider) verifiedAny = true;
            }
            if (verifiedAny) await this.hydrateVenueContext(meetingAt, meetingAt + 2 * HOUR);
          }
        } catch (error) {
          catalogCurrent = false;
          this.net.setVenueRuntimeContext({ venueCatalog: null });
          this.host.log(`[meetup] venue context refresh unavailable (${this.id}): ${error instanceof Error ? error.message : "unknown error"}`);
        }
        const accounts = this.host.accounts;
        const members = accounts && await Promise.all(participants.map(async memberId => {
          const e164 = this.addressOf(memberId);
          if (!e164) return;
          const own = await accounts.activeMembership(this.app, { e164, personId: null });
          if (own?.membership.memberId === memberId) return { e164, memberId, personId: own.person.id };
        }));
        if (!members?.every(member => member !== undefined)) return "consent_changed";
        this.unit.bookingConsent = { opportunityId, members };
        return catalogCurrent ? "current" : "catalog_unavailable";
      },
      // peon (#9): a posting the manager confirmed (or staff saved) is written with the unit (writeUnit).
      onPosting: p => { this.unit.postings.push(p); },
      onGigPosting: g => { this.unit.gigPostings.push(g); },
      onStructuredTags: (memberId, tags) => { this.unit.structuredTags.push({ memberId, tags }); },
      memberInviteTurnAllowed: (memberId, messageId) => this.signedMemberTurn(memberId, messageId),
      lateArrivalTurnAllowed: (memberId, messageId) => this.signedMemberTurn(memberId, messageId),
      onPrivateInviteTurn: (memberId, messageId) => {
        if (this.signedMemberTurn(memberId, messageId)) this.unit.privateInviteTurn = true;
      },
      homeHelpIntakePrompt: memberId => {
        if (!this.signedMemberTurn(memberId)) return;
        this.unit.privateHomeHelpTurn = true;
        return BOUNDED_HOME_HELP_PROMPT;
      },
      issueMemberInvite: request => {
        const staged = this.host.stageMemberInvitation?.(this, request);
        if (!staged) return;
        this.unit.memberInvitation = staged;
        return staged.status === "issued" ? { status: "issued", url: staged.url } : { status: "review", reviewId: staged.review.id };
      },
    });
    this.net.init(this.context());
    this.adapter = typeof o.adapter === "function" ? o.adapter(this.net, this) : o.adapter ?? new DryRunAdapter(host.log);
    this.adapter.attach?.(this);
  }

  private get sql() { return this.host.sql; }
  get clock() { return this.host.clock; }
  /** The service's connection pool (the persisted queue writes platform.outbound with it). */
  get db(): SQL { return this.host.sql; }
  /** This instance's name (the queue's lease owner). */
  get instance(): string { return this.host.instance; }

  // ------------------------------------------------------------------ send-time checks of the persisted queue
  async notificationCurrent(id: string): Promise<boolean> {
    return this.host.notificationCurrent ? this.host.notificationCurrent(id) : false;
  }

  notificationHandoffUrl(id: string, body: string): Promise<string | undefined> {
    return this.host.notificationHandoffUrl?.(id, body) ?? Promise.resolve(undefined);
  }

  async notificationClaimCurrent(tx: SQL, row: QueueRow): Promise<boolean> {
    return this.host.notificationClaimCurrent ? this.host.notificationClaimCurrent(tx, row) : false;
  }

  /** Consent at send time for one queued message: the platform consent ledger (and bans), then the member's own opt-out. */
  async optedOut(id: string, memberId: MemberId | undefined, to: string): Promise<boolean> {
    // The platform consent ledger, suppression and bans by address: also for a direct text to a non-member.
    const probe: Outbound = { id, memberId: memberId ?? ("" as MemberId), to, body: "", kind: "transactional", proactive: false, system: false, ts: this.clock.now() };
    if ((await this.host.consentRefused?.(this, [probe]))?.has(id)) return true;
    if (!memberId) return false;
    const [r] = await this.scoped(tx => tx`select opted_out from network.members where app_id = ${this.app.id} and id = ${memberId}`);
    return r?.opted_out === true;
  }
  /** The person cap at send time (a proactive message): true when the slot was taken. */
  async capTake(id: string, memberId: MemberId): Promise<boolean> {
    const probe: Outbound = { id, memberId, body: "", kind: "proactive", proactive: true, system: false, ts: this.clock.now() };
    return !(await this.host.capRefused(this, [probe])).has(id);
  }
  async capRelease(id: string): Promise<void> { await this.host.capRelease?.([id]); }

  // ------------------------------------------------------------------ relay (packages/network/src/relay.ts)
  async relayParties(ids: MemberId[], tx?: SQL, stored?: readonly NetworkState[]): Promise<Map<MemberId, RelayCanonical>> {
    const out = new Map<MemberId, RelayCanonical>();
    if (!ids.length) return out;
    const read = async (t: SQL) => {
      const rows = await t`select m.id,m.person_id,m.account_status,m.opted_out,(authority.staff_held or authority.report_held) as safety_held,authority.minor_signal_at,
        (select p.e164 from platform.phone_identities p where p.person_id=m.person_id order by p.e164 limit 1) as e164,
        authority.teen_pool_held as teen_held, authority.age_check_failed, authority.age_check_passed
        from network.members m left join platform.matching_ages authority on authority.app_id=m.app_id and authority.member_id=m.id
        where m.app_id=${this.app.id} and m.id in ${t(ids)}`;
      const states = stored ?? (await t<{ state: NetworkState | string }[]>`select state from network.network_state where id=${this.pg.id}`)
        .map(s => (typeof s.state === "string" ? JSON.parse(s.state) : s.state) as NetworkState);
      return { rows: rows as Row[], states };
    };
    const { rows, states } = tx ? await read(tx) : await this.scoped(read);
    const accounts = tx ? this.host.accountsFor?.(tx) ?? this.host.accounts : this.host.accounts;
    const now = this.clock.now();
    for (const id of ids) {
      const r = rows.find(x => x.id === id), e164 = r?.e164 as string | undefined;
      const state = states.find(s => s.members.some(x => x.id === id));
      const sm = state?.members.find(x => x.id === id);
      let bound = false, adult = false, teen = false, birthKey = 0;
      if (accounts && r?.person_id && e164 && state && sm && !state.declinedIds.includes(id)) {
        const binding = await accounts.activeMembership(this.app, { e164, personId: r.person_id as string });
        if (binding?.membership.memberId === id) {
          bound = true;
          const record = await accounts.ageRecord(e164, binding.person);
          birthKey = record.birthKey ?? 0;
          const signalAt = r.minor_signal_at !== null && r.minor_signal_at !== undefined ? new Date(r.minor_signal_at as string | Date).getTime() : undefined;
          const signalOpen = personMinorSignalOpen(signalAt !== undefined, signalAt ?? 0, sm.minorClearedAt !== undefined, sm.minorClearedAt ?? 0) || sm.minorSignal === true;
          const doubt = record.ageConflict || sm.ageConflict === true || sm.ageUnknown === true;
          adult = canBeMatched(await accounts.lowestAge(e164, binding.person)) && sm.minor !== true && !signalOpen && !doubt && sm.minorReported !== true;
          teen = record.birthKey !== undefined
            && teenReady(record.birthExact, doubt, signalOpen, sm.minorReported === true, sm.olderReported === true, record.teenBarred || r.teen_held === true, r.age_check_failed === true, r.age_check_passed === true)
            && teenPartnerAge(record.birthKey, earliestDayKeyOf(now), latestDayKeyOf(now));
        }
      }
      out.set(id, { adult, optedOut: !r || r.opted_out === true || !bound, held: !r || r.account_status !== "active" || r.safety_held === true, teenReady: teen, birthKey });
    }
    return out;
  }

  /** Recheck a booked meeting logistics notice after asynchronous queue gates. */
  async groupLateArrivalAdmission(tx: SQL, row: { id: string; app: string; kind: string; text: string; memberId?: MemberId | null; oppId?: string }): Promise<RecipientCheck> {
    const refused: RecipientCheck = { ok: false, reason: "group_late_arrival_changed" };
    const delivery = parseLateArrivalDeliveryId(row.id);
    const app = this.app.id;
    if (!delivery || row.app !== app || delivery.app !== app || row.kind !== "transactional"
      || row.memberId !== delivery.to || row.oppId !== delivery.oppId) return refused;
    const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where id=${this.pg.id} and app_id=${app} for share`;
    const opp = saved?.state.opps.find(o => o.id === delivery.oppId);
    if (!saved || !opp || opp.stage !== "scheduled" || opp.meetingAt !== delivery.meetingAt
      || (opp.scheduleRevision ?? 0) !== delivery.revision) return refused;
    const notice = lateArrivalText(isLateArrivalPairBooking(opp));
    if (row.text !== notice) return refused;
    const receipts = await this.bookingNoticeReceipts(tx, opp, this.clock.now());
    const received = (id: MemberId) => receipts.has(id);
    if (!storedLateArrivalCurrent(saved.state, delivery, this.clock.now(), received)) return refused;
    const [message] = await tx`select id from network.messages where app_id=${app} and id=${row.id}
      and direction='outbound' and type='relay' and member_id=${delivery.to} and opportunity_id=${delivery.oppId} and body=${notice}`;
    if (!message || await this.canonicalPairBlocked(tx, delivery.from, delivery.to)) return refused;
    const parties = await this.relayParties([delivery.from, delivery.to], tx, [saved.state]);
    if (![delivery.from, delivery.to].every(id => {
      const party = parties.get(id);
      return party?.adult && !party.optedOut && !party.held;
    })) return refused;
    return storedLateArrivalCurrent(saved.state, delivery, this.clock.now(), received) ? { ok: true } : refused;
  }

  private async bookingNoticeReceipts(tx: SQL, opp: NetworkState["opps"][number], now: number): Promise<Map<MemberId, number>> {
    const receipts = new Map<MemberId, number>();
    const roster = [...new Set(opp.participants)].filter(id => opp.bookedAt?.[id] !== undefined
      && opp.status.some(([member, status]) => member === id && status === "yes"));
    if (roster.length === 0) return receipts;
    const revision = opp.scheduleRevision ?? 0;
    const lane = opp.lane ?? null;
    const batch = await currentBookingReceipts(
      tx,
      this.app.id,
      roster.map(memberId => ({ oppId: opp.id, memberId, revision, lane })),
    );
    for (let i = 0; i < roster.length; i++) {
      const receipt = batch.get(i);
      const sentAt = receipt?.sent_at?.getTime();
      if (receipt && sentAt !== undefined && bookingNoticeReceived(receipt.status, sentAt, now)) {
        receipts.set(roster[i]!, sentAt);
      }
    }
    return receipts;
  }

  /** Admit the exact reviewed introduction against current database state on the actual send. */
  async cofounderAdmission(tx: SQL, row: { id: string; memberId?: MemberId | null; oppId?: string }): Promise<RecipientCheck> {
    const refused: RecipientCheck = { ok: false, reason: "cofounder_intent_changed" };
    if (!row.memberId || !row.oppId) return refused;
    const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where id=${this.pg.id} for share`;
    const opp = saved?.state.opps.find(o => o.id === row.oppId);
    if (!opp || opp.lane !== "Cofounder" || opp.participants.length !== 2 || !opp.participants.includes(row.memberId)) return refused;
    const revealing = row.id.startsWith(`${cofounderDeliveryIdPrefix}reveal:`);
    if (!revealing && !row.id.startsWith(`${cofounderDeliveryIdPrefix}probe:`)) return refused;
    if (revealing ? opp.stage !== "scheduled" : opp.stage !== "probing") return refused;
    const [first, second] = opp.participants as [MemberId, MemberId];
    const ids = [opp.cofounderIntents?.[first], opp.cofounderIntents?.[second]];
    if (!ids[0] || !ids[1] || ids[0] === ids[1]) return refused;
    const app = this.app.id, now = this.clock.now();
    const rows = await tx`select * from network.intents where app_id=${app} and id in ${tx(ids)} order by id for share`;
    const intents = rows.map(intentOf);
    const current = (memberId: MemberId) => {
      const bound = opp.cofounderIntents?.[memberId];
      const exact = intents.find(i => i.memberId === memberId && i.id === bound);
      return !!exact && cofounderBoundIntentCurrent(exact.id === bound, exact.objective === cofounderIntentObjective
        && cofounderIntentEligible(exact.app ?? "", app, exact.category, exact.details ?? "", standingIntentLive(exact, now)));
    };
    if (!current(first) || !current(second) || await this.canonicalPairBlocked(tx, first, second)) return refused;
    const members = await tx`select id, prefs, participation_state, participation_window, opted_out from network.members
      where app_id=${app} and id in ${tx(opp.participants)} order by id for share`;
    const parties = await this.relayParties(opp.participants, tx, [saved!.state]);
    const eligible = members.length === 2 && members.every(member => {
      const party = parties.get(member.id);
      const trust = saved!.state.trust?.find(record => record.id === member.id)?.level ?? "ok";
      return party?.adult === true && !party.held && !party.optedOut && trust === "ok" && storedInviteNoticePartyCurrent(saved!.state, member.id, now)
        && member.prefs?.categoriesOptIn?.includes("professional") && member.prefs?.formats?.includes("one_to_one")
        && !member.prefs?.onlyWhenAsked && effectiveParticipation(member as Parameters<typeof effectiveParticipation>[0], now).state !== "paused";
    });
    const active = cofounderPairCurrent(first !== second, true, true, eligible);
    const bothAccepted = opp.participants.every(id => opp.status.some(([key, status]) => key === id && status === "yes") && opp.contacted.includes(id));
    return cofounderDeliveryAllowed(active, reviewApproved(opp.review), revealing, bothAccepted) ? { ok: true } : refused;
  }

  private peonHireContacts(tx: SQL, memberId: MemberId, ids: readonly string[]) {
    return tx<HireContact[]>`select id,opportunity_id,type,body from network.messages
      where app_id='peon' and member_id=${memberId} and id in ${tx([...ids])} and direction='outbound'
        and opportunity_id is not null and type in ('probe','proposal') order by opportunity_id,id`;
  }

  /** The carrier's claim already locks the exact peer roster in state/person order. */
  private async peonHireContactCurrent(tx: SQL, contact: HireContact, memberId: MemberId, body: string): Promise<boolean> {
    const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where id=${this.pg.id} and app_id='peon' for share`;
    const opp = saved?.state.opps.find(item => item.id === contact.opportunity_id);
    if (!opp) return false;
    if (!opp.seat) return true;
    const { seat, participants, review } = opp;
    const candidate = participants.find(id => id !== seat.manager);
    if (contact.body !== body || !candidate || participants.length !== 2 || !participants.includes(seat.manager)
      || !participants.includes(memberId) || !this.matchingAllowed || !saved?.state.matchingEnabled) return false;
    const now = this.clock.now(), reveal = contact.type === "proposal", statuses = new Map(opp.status);
    const managerProbe = !reveal && memberId === seat.manager;
    const slot = managerProbe ? saved.state.members.find(member => member.id === memberId)?.awaiting : undefined;
    if (!managerQuestionDeliveryCurrent(managerProbe, slot?.kind === "probe" && slot.oppId === opp.id, slot?.probeReceiptId === contact.id)) return false;
    const original = opp.sentAt?.[memberId];
    const deadline = managerProbe ? managerQuestionDeadline(opp.deadline, original !== undefined, original ?? 0, probeResponseMs(false, false)) : opp.deadline;
    const phase = reveal
      ? opp.stage === "scheduled" && (opp.workIntro
        ? (opp.workIntro.videoSlotAt !== undefined
          ? now < opp.workIntro.videoSlotAt
          : !opp.feedbackSent && now < (opp.workIntro.followupDueAt ?? (opp.meetingAt ?? 0) + 7 * DAY))
        : now < (opp.meetingAt ?? 0)) && opp.bookedTold?.includes(memberId) === true
      : opp.stage === "probing" && now < deadline && opp.contacted.includes(memberId) && statuses.get(memberId) === "probing";
    const accepted = (id: MemberId) => statuses.get(id) === (reveal ? "yes" : "available") && opp.contacted.includes(id);
    const approved = reviewApproved(review);
    if (!hireContactAllowed(true, approved, phase, memberId === seat.manager, reveal, accepted(candidate), accepted(seat.manager))) return false;
    if (await this.canonicalPairBlocked(tx, candidate, seat.manager)) return false;
    const parties = await this.relayParties(participants, tx, [saved.state]);
    if (!participants.every(id => {
      const party = parties.get(id);
      return party?.adult === true && !party.held && !party.optedOut && storedInviteNoticePartyCurrent(saved.state, id, now);
    })) return false;
    const [intents, facets] = await Promise.all([
      tx`select * from network.intents where app_id='peon' and member_id in ${tx(participants)} order by member_id,id`,
      tx`select * from network.facets where app_id='peon' and member_id in ${tx(participants)} and status<>'rejected'
        and ${automatedFacetPredicate(tx)} order by member_id,id`,
    ]);
    return hireSeatCurrent(seat, readHireEvidence({ intents: intents.map(intentOf), facets: facets.map(facetOf) }, seat, candidate, now, false));
  }

  async peonHireAdmission(tx: SQL, row: Pick<QueueRow, "id" | "app" | "memberId" | "oppId" | "text">): Promise<RecipientCheck> {
    if (!isBusinessDomain(this.app.id) || !isBusinessDomain(row.app) || !row.memberId || !row.oppId) return { ok: true };
    const [contact] = await this.peonHireContacts(tx, row.memberId, [row.id]);
    const current = !contact || (contact.opportunity_id === row.oppId && await this.peonHireContactCurrent(tx, contact, row.memberId, row.text));
    return current ? { ok: true } : { ok: false, reason: "peon_search_changed" };
  }

  async peonHireRepliesCurrent(tx: SQL, memberId: MemberId, ids: readonly string[], bodies: readonly string[]): Promise<boolean> {
    if (!isBusinessDomain(this.app.id) || !ids.length) return true;
    for (const contact of await this.peonHireContacts(tx, memberId, ids)) {
      await lockPeerOpportunityContact(tx, this.app.id, this.pg.id, memberId, contact.id);
      if (!await this.peonHireContactCurrent(tx, contact, memberId, bodies[ids.indexOf(contact.id)] ?? "")) return false;
    }
    return true;
  }

  private async slopContact(tx: SQL, row: QueueRow) {
    if (!isDatingDomain(this.app.id) || row.app !== this.app.id || !row.oppId || !row.memberId) return;
    const [contact] = await tx<{ type: "probe" | "proposal"; body: string }[]>`select msg.type,msg.body from network.messages msg
      where msg.app_id=${row.app} and msg.id=${row.id} and msg.opportunity_id=${row.oppId}
        and msg.member_id=${row.memberId} and msg.direction='outbound' and msg.type in ('probe','proposal')`;
    return contact;
  }

  /** Lock the exact reviewed pair before the queue takes its usual one-recipient locks. */
  async lockSlopPairAdmission(tx: SQL, row: QueueRow): Promise<void> {
    if (!await this.slopContact(tx, row)) return;
    const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state
      where id=${this.pg.id} and app_id=${row.app} for share`;
    const opp = saved?.state.opps.find(item => item.id === row.oppId);
    if (!opp || opp.participants.length !== 2 || !opp.participants.includes(row.memberId!)) return;
    await tx`select person.id from platform.people person join network.members member on member.person_id=person.id
      where member.app_id=${row.app} and member.id in ${tx(opp.participants)} order by person.id for update of person`;
    await tx`select id from network.members where app_id=${row.app} and id in ${tx(opp.participants)} order by id for update`;
  }

  /** Recheck both live Slop profiles after the asynchronous gates, in the queue's claim transaction. */
  async slopPairAdmission(tx: SQL, row: QueueRow): Promise<RecipientCheck> {
    const contact = await this.slopContact(tx, row);
    if (!contact) return { ok: true };
    const refused: RecipientCheck = { ok: false, reason: "slop_pair_changed" };
    const check = this.wiring.hooks?.hardDatingPairCurrent;
    if (!check || contact.body !== row.text) return refused;
    const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state where id=${this.pg.id} and app_id=${row.app}`;
    const state = saved?.state;
    const opp = state?.opps.find(item => item.id === row.oppId);
    if (!state || !opp || opp.category !== "romance" || opp.participants.length !== 2 || !opp.participants.includes(row.memberId!)) return refused;
    const [first, second] = opp.participants as [MemberId, MemberId];
    const reveal = contact.type === "proposal";
    const now = this.clock.now();
    const stageCurrent = reveal ? opp.stage === "scheduled" : opp.stage === "probing" && opp.contacted.includes(row.memberId!)
      && opp.status.some(([memberId, status]) => memberId === row.memberId && status === "probing");
    const approved = stageCurrent && reviewApproved(opp.review);
    const accepted = opp.participants.every(id => opp.status.some(([memberId, status]) => memberId === id && status === "yes"));
    if (!slopPairContactAllowed(approved, first !== second, reveal, accepted)) return refused;
    if (!opp.participants.every(id => storedInviteNoticePartyCurrent(state, id, now) && !state.trust?.some(t => t.id === id && t.level !== "ok"))) return refused;
    const pair = [first, second].sort().join("|");
    if (state.blocks.includes(pair) || state.avoid.includes(pair) || await this.canonicalPairBlocked(tx, first, second)) return refused;
    for (const party of (await this.relayParties(opp.participants, tx, [state])).values()) if (!party.adult || party.held || party.optedOut) return refused;

    const [members, facets, presence, blocks] = await Promise.all([
      tx`select m.id,m.name,m.home_city,m.prefs,m.participation_state,m.participation_window,m.joined_at,m.unanswered_proactive,a.age
        from network.members m join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
        where m.app_id=${row.app} and m.id in ${tx(opp.participants)} and m.account_status='active' and not m.opted_out order by m.id`,
      tx`select * from network.facets where app_id=${row.app} and member_id in ${tx(opp.participants)} and status<>'rejected'
        and ${automatedFacetPredicate(tx)} order by member_id,id`,
      tx`select * from network.presence where app_id=${row.app} and member_id in ${tx(opp.participants)} order by member_id,city,type`,
      // Mirror the snapshot's direct edges plus its canonical person blocks for these subjects.
      tx`select from_id,to_id,created_at from network.edges where app_id=${row.app} and type='blocked' and to_id in ${tx(opp.participants)}
        union all
        select f.id,t.id,pb.at from platform.person_blocks pb
          join network.members f on f.person_id=pb.from_person and f.app_id=${row.app}
          join network.members t on t.person_id=pb.to_person and t.app_id=${row.app}
          where t.id in ${tx(opp.participants)} and not exists (
            select 1 from network.edges e where e.app_id=${row.app} and e.from_id=f.id and e.to_id=t.id and e.type='blocked')
        order by from_id,to_id`,
    ]);
    const input: Parameters<typeof check>[0] = {
      now, members: members.map(m => ({ id: m.id, name: m.name, homeCity: m.home_city, prefs: m.prefs, age: m.age,
        state: effectiveParticipation(m as Parameters<typeof effectiveParticipation>[0], now).state,
        joinedAt: m.joined_at?.getTime() ?? 0, unansweredProactive: m.unanswered_proactive })),
      facets: [...facets.map(facetOf), ...state.members.filter(m => opp.participants.includes(m.id))
        .flatMap(m => (m.appTags ?? []).map(tag => appTagFacet(m.id, tag)))],
      presence: presence.map(presenceOf), intents: [], recentProposals: [],
      edges: blocks.map(e => ({ from: e.from_id, to: e.to_id, type: "blocked", strength: 1, explicit: true, createdAt: e.created_at.getTime() })),
      recentAsks: state.asks, feedback: state.feedback, interactions: state.interactions,
    };
    const prepared = this.wiring.hooks?.engineInput?.(input) ?? input;
    return check(prepared, opp.participants) ? { ok: true } : refused;
  }

  async relayAdmission(tx: SQL, row: { id: string; memberId?: string | null; oppId?: string }): Promise<RecipientCheck> {
    const no = (reason: string): RecipientCheck => ({ ok: false, reason });
    const id = /^relay:([^:]+)(:ask)?$/.exec(row.id);
    if (!id || !row.memberId) return no("relay:unknown");
    const to = row.memberId as MemberId, app = this.app.id;
    const [saved] = await tx`select state from network.network_state where id=${this.pg.id} for share`;
    if (!saved?.state) return no("relay:no_state");
    const state = (typeof saved.state === "string" ? JSON.parse(saved.state) : saved.state) as NetworkState;
    let from: MemberId | undefined, matchId: string | undefined, textItem = false;
    if (id[2]) {
      const now = this.clock.now();
      const request = state.relay?.swaps.find(swap => swap.itemId === id[1] && swap.matchId === row.oppId && swap.to === to);
      if (!request || relayConsentStale(request.at, now, RELAY_SWAP_TTL_MS)) return no("relay:ask_expired");
      matchId = request.matchId;
      from = request.from;
    } else {
      const [rec] = await tx<{ opportunity_id: string; kind: string; from_member: MemberId; to_member: MemberId; at: Date | string; decision: string; review: string | null; reasons: string[] }[]>`
        select opportunity_id,kind,from_member,to_member,at,decision,review,reasons from network.relay_records where app_id=${app} and item_id=${id[1]!}`;
      if (!rec || rec.to_member !== to) return no("relay:not_passed");
      const withdrawn = rec.reasons.includes(SWAP_WITHDRAWN);
      if (!relayRecordMayDispatch(rec.decision === "pass", rec.review ?? "", withdrawn)) return no(withdrawn ? SWAP_WITHDRAWN : "relay:not_passed");
      if (rec.kind === "contact_share") {
        const [other] = await tx<{ decision: string; review: string | null; reasons: string[] | null; status: string | null }[]>`
          select r.decision,r.review,r.reasons,o.status from network.relay_records r
          left join platform.outbound o on o.app_id = r.app_id and o.id = 'relay:' || r.item_id
          where r.app_id=${app} and r.opportunity_id=${rec.opportunity_id} and r.kind='contact_share'
            and r.from_member=${rec.to_member} and r.to_member=${rec.from_member} and r.at=${rec.at} limit 1`;
        if (!other || !relayRecordMayDispatch(other.decision === "pass", other.review ?? "", !!other.reasons?.includes(SWAP_WITHDRAWN))
          || (other.status && NOT_SENT.test(other.status))) return no("relay:swap_partner");
      }
      from = rec.from_member;
      matchId = rec.opportunity_id;
      textItem = rec.kind === "text";
      if (row.oppId && row.oppId !== matchId) return no("relay:pair");
    }
    if (!from || !matchId) return no("relay:pair");
    return this.relayPairAdmission(tx, state, from, to, matchId, textItem);
  }

  private async relayPairAdmission(tx: SQL, state: NetworkState, from: MemberId, to: MemberId, matchId: string, textOnly: boolean): Promise<RecipientCheck> {
    const no = (reason: string): RecipientCheck => ({ ok: false, reason });
    const now = this.clock.now();
    const why = relayDispatchCheck(state, { matchId, from, to, now, teenText: textOnly });
    if (why) return no(why);
    if (await this.canonicalPairBlocked(tx, from, to)) return no("party:blocked");
    const parties = await this.relayParties([from, to], tx, [state]);
    const opp = state.opps.find(x => x.id === matchId);
    const teen = textOnly && !!opp && opp.teenRuleAt !== undefined && teenFriendApp(this.app.id) && !storedTeenStop(state) && teenFriendCategory(this.app.id, opp.category)
      && groupAgeAllowed(true, true, earliestDayKeyOf(now), latestDayKeyOf(now),
        [from, to].map(id => { const c = parties.get(id); return { adult: c?.adult === true, ready: c?.teenReady === true, birthKey: c?.birthKey ?? 0 }; }));
    for (const [, c] of parties) {
      if (!c.adult && !teen) return no("party:age");
      if (c.optedOut) return no("party:opted_out");
      if (c.held) return no("party:held");
    }
    return { ok: true };
  }

  private async canonicalPairBlocked(tx: SQL, from: MemberId, to: MemberId): Promise<boolean> {
    const app = this.app.id;
    const [blocked] = await tx`select 1 as b from network.edges where app_id=${app} and type='blocked'
      and ((from_id=${from} and to_id=${to}) or (from_id=${to} and to_id=${from}))
      union all select 1 from platform.person_blocks pb join network.members f on f.app_id=${app} and f.id=${from} join network.members t on t.app_id=${app} and t.id=${to}
      where (pb.from_person=f.person_id and pb.to_person=t.person_id) or (pb.from_person=t.person_id and pb.to_person=f.person_id) limit 1`;
    return !!blocked;
  }

  async invitationNoticeAdmission(tx: SQL, id: string, recipient?: MemberId | null): Promise<boolean> {
    if (!recipient) return false;
    const [row] = await tx`select invite_join_members from network.messages where app_id=${this.app.id} and id=${id}
      and direction='outbound' and member_id=${recipient}`;
    return this.invitationNoticeCurrent(tx, recipient, row?.invite_join_members as MemberId[] | undefined);
  }

  async lockHomeHelpConsentAdmission(tx: SQL, id: string, recipient?: MemberId | null): Promise<void> {
    const noticeId = homeHelpNoticeId(id);
    if (!noticeId || !recipient) return;
    await tx`select id from network.network_state where id=${this.pg.id} for share`;
    await lockHomeHelpNoticeRoster(tx, this.app.id, noticeId, recipient);
  }

  async homeHelpConsentAdmission(tx: SQL, row: { id: string; memberId?: MemberId | null; to: string; text: string }): Promise<boolean> {
    const noticeId = homeHelpNoticeId(row.id);
    return !!noticeId && !!row.memberId && !!await this.host.homeHelpNoticeCurrent?.(tx, this.app, noticeId, row.memberId, row.to, row.text);
  }

  async gatheringInvitationAdmission(tx: SQL, row: QueueRow): Promise<RecipientCheck> {
    const accounts = this.host.accountsFor?.(tx);
    if (!accounts || !this.matchingAllowed) return { ok: false, reason: "gathering_invitation_changed" };
    return gatheringInvitationAdmission(tx, this.app, this.pg.id, accounts, row, this.clock.now());
  }

  async gatheringNoticeAdmission(tx: SQL, row: QueueRow): Promise<RecipientCheck> {
    const accounts = this.host.accountsFor?.(tx);
    if (!accounts || !this.matchingAllowed) return { ok: false, reason: "gathering_notice_changed" };
    return gatheringNoticeAdmission(tx, this.app, this.pg.id, accounts, row, this.clock.now());
  }

  private async gatheringRepeatState(tx: SQL, lock = false): Promise<NetworkState | undefined> {
    if (this.id !== "ntwrk:nyc") return;
    const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state
      where app_id=${this.app.id} and id=${this.pg.id} ${lock ? tx`for share` : tx``}`;
    return saved?.state;
  }

  async lockGatheringRepeatClaim(tx: SQL, oppId: string): Promise<void> {
    const state = await this.gatheringRepeatState(tx, true);
    const source = state?.opps.find(item => item.id === oppId)?.gatheringRepeat;
    if (source) await lockGatheringMatchSource(tx, this.app, source);
  }

  private async gatheringRepeatMessageCurrent(tx: SQL, state: NetworkState, message: GatheringRepeatMessage, memberId: string,
    address: string, body: string): Promise<boolean> {
    const opportunity = state.opps.find(item => item.id === message.opportunity_id);
    if (!opportunity) return false;
    const { gatheringRepeat: source, participants, review } = opportunity;
    const statuses = new Map(opportunity.status);
    const exactMessage = message.body === body && participants.includes(memberId);
    if (message.type === "scheduling" && bookedUpdateKey(message.id)) {
      return exactMessage && opportunity.stage === "scheduled" && statuses.get(memberId) === "yes" && reviewApproved(review);
    }
    const probe = message.type === "probe" || message.type === "scheduling";
    const initialBooking = message.type === "proposal" && !message.id.startsWith(RESCHEDULE_QUEUE_PREFIX);
    if (!probe && !initialBooking) return exactMessage;
    const exactPair = !!source && participants.length === 2 && source.members.every(id => participants.includes(id));
    const approved = reviewApproved(review);
    const lifecycle = probe
      ? opportunity.stage === "probing" && statuses.get(memberId) === "probing" && message.id === gatheringRepeatProbeKey(opportunity.id, memberId, message.type === "scheduling")
      : opportunity.stage === "scheduled" && participants.every(id => statuses.get(id) === "yes" && opportunity.contacted.includes(id))
        && opportunity.bookedTold?.includes(memberId) === true;
    const matchingOn = this.matchingAllowed && state.matchingEnabled;
    const accounts = this.host.accountsFor?.(tx);
    const current = !!accounts && !!source && matchingOn && exactPair && approved && lifecycle && exactMessage
      && await gatheringMatchSourceCurrent(tx, accounts, this.app, source, this.clock.now(), { memberId, e164: address }, state);
    return gatheringRepeatContactAllowed(matchingOn, exactPair, approved, lifecycle, exactMessage, current);
  }

  async gatheringRepeatClaim(tx: SQL, row: QueueRow): Promise<boolean> {
    if (!row.memberId || !row.oppId || row.app !== this.app.id) return false;
    const state = await this.gatheringRepeatState(tx);
    if (!state) return false;
    const [message] = await tx<GatheringRepeatMessage[]>`select id,opportunity_id,type,body from network.messages
      where app_id=${this.app.id} and id=${row.id} and opportunity_id=${row.oppId} and member_id=${row.memberId} and direction='outbound'`;
    if (!message) return row.id.startsWith("relay:");
    if (message.type === "probe" || message.type === "scheduling" || message.type === "proposal") {
      if (row.mediaUrls.length) return false;
    }
    return this.gatheringRepeatMessageCurrent(tx, state, message, row.memberId, row.to, row.text);
  }

  async gatheringRepeatRepliesCurrent(tx: SQL, memberId: string, address: string, ids: readonly string[], bodies: readonly string[]): Promise<boolean> {
    if (this.app.id !== "ntwrk") return true;
    const messages = await tx<GatheringRepeatMessage[]>`select id,opportunity_id,type,body from network.messages
      where app_id=${this.app.id} and id=any(${tx.array([...ids], "TEXT")}) and member_id=${memberId} and direction='outbound'
        and starts_with(opportunity_id,${gatheringRepeatOppPrefix}) order by opportunity_id,id`;
    if (!messages.length) return true;
    const state = await this.gatheringRepeatState(tx, true);
    if (!state) return false;
    for (const message of messages) {
      const source = state.opps.find(item => item.id === message.opportunity_id)?.gatheringRepeat;
      if (source) await lockGatheringMatchSource(tx, this.app, source);
      if (!await this.gatheringRepeatMessageCurrent(tx, state, message, memberId, address, bodies[ids.indexOf(message.id)] ?? "")) return false;
    }
    return true;
  }

  async expectedInvitationAdmission(tx: SQL, row: { id: string; to: string; text: string }): Promise<boolean> {
    return !!await this.host.admitExpectedInvitation?.(tx, this, row);
  }

  async expectedInvitationClaimed(tx: SQL, row: { id: string; to: string; text: string }): Promise<void> {
    if (!this.host.claimExpectedInvitation) throw new Error("Expected invitation attempt store is unavailable");
    await this.host.claimExpectedInvitation(tx, this, row);
  }

  private async invitationNoticeCurrent(tx: SQL, inviter: MemberId, invitees?: readonly MemberId[]): Promise<boolean> {
    if (!invitees?.length) return false;
    const app = this.app.id;
    const links = await tx`select i.id,i.home_city,v.home_city as inviter_home from network.members i join network.members v on v.app_id=i.app_id and v.id=i.invited_by
      where i.app_id=${app} and v.id=${inviter} and i.id in ${tx([...invitees])}
      and not exists(select 1 from network.edges b where b.app_id=${app} and b.type='blocked'
        and ((b.from_id=i.id and b.to_id=v.id) or (b.from_id=v.id and b.to_id=i.id)))
      and not exists(select 1 from platform.person_blocks b where (b.from_person=i.person_id and b.to_person=v.person_id)
        or (b.from_person=v.person_id and b.to_person=i.person_id))`;
    if (links.length !== invitees.length) return false;
    const ownerOf = (city: string) => this.host.conversationNetworkId?.(app, city) ?? this.id;
    const members = new Map<MemberId, string>([[inviter, ownerOf(links[0]!.inviter_home as string)]]);
    if (members.get(inviter) !== this.id) return false;
    for (const row of links) members.set(row.id as string, ownerOf(row.home_city as string));
    const stateRows = await tx`select id,state from network.network_state where id in ${tx([...new Set(members.values())])}`;
    const states = new Map(stateRows.map(row => [row.id as string, (typeof row.state === "string" ? JSON.parse(row.state) : row.state) as NetworkState]));
    if (![...members].every(([member, network]) => {
      const state = states.get(network);
      return state && storedInviteNoticePartyCurrent(state, member, this.clock.now());
    })) return false;
    const parties = await this.relayParties([...members.keys()], tx, [...states.values()]);
    return [...parties.values()].every(party => party.adult && !party.optedOut && !party.held);
  }

  /** Current canonical parties for a selected photo; no participant or phone is selected by the model. */
  async relayPhotoParties(input: { app: AppInfo["id"]; threadId: string; senderPersonId: string }, transaction?: SQL): Promise<{
    senderPersonId: string; senderMemberId: string; recipientPersonId: string; recipientMemberId: string;
  } | undefined> {
    if (input.app !== this.app.id) return;
    const read = async (tx: SQL) => {
      await tx`select set_config('app.app_id', ${this.app.id}, true)`;
      // This lookup can run under the photo item's lock. Do not take the inverse
      // network_state lock order; the outbound queue owns its final shared lock.
      const [saved] = await tx`select state from network.network_state where id=${this.pg.id}`;
      if (!saved?.state) return;
      const state = (typeof saved.state === "string" ? JSON.parse(saved.state) : saved.state) as NetworkState;
      const op = state.opps.find(o => o.id === input.threadId);
      if (!op || op.participants.length !== 2) return;
      const rows = await tx`select id,person_id from network.members where app_id=${this.app.id} and id in ${tx(op.participants)}`;
      const sender = rows.find((r: Row) => r.person_id === input.senderPersonId);
      const recipient = rows.find((r: Row) => r.id !== sender?.id);
      if (!sender?.person_id || !recipient?.person_id || recipient.person_id === sender.person_id) return;
      const allowed = await this.relayPairAdmission(tx, state, sender.id as MemberId, recipient.id as MemberId, op.id, false);
      if (!allowed.ok) return;
      return { senderPersonId: sender.person_id as string, senderMemberId: sender.id as string,
        recipientPersonId: recipient.person_id as string, recipientMemberId: recipient.id as string };
    };
    return transaction ? read(transaction) : this.scoped(read);
  }

  /** A transaction for this app: row-level security (network_service) shows and accepts this app's rows only. */
  scoped<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
    return this.sql.begin(async tx => {
      await tx`select set_config('app.app_id', ${this.app.id}, true),
        set_config('app.age_as_of', ${new Date(this.clock.now()).toISOString()}, true)`;
      return fn(tx);
    }) as Promise<T>;
  }

  /** The stored state of this network (inside an app-scoped transaction). */
  private async loadState(fence = false): Promise<NetworkState | undefined> {
    return this.scoped(async tx => {
      if (fence) this.applyCapital(await readCapitalChanges(tx, this.app.id, this.capitalCursor));
      const [r] = await tx`select state, xmin::text as v from network.network_state where id = ${this.pg.id}`;
      const s = r?.state;
      if (fence) this.pg.seen = r?.v;
      // A state without its relay log gets it back from network.relay_records (store.ts).
      return loadRelayRows(tx, s === undefined ? undefined : ((typeof s === "string" ? JSON.parse(s) : s) as NetworkState), this.app.id, this.pg.id);
    });
  }

  /**
   * After a restart: the state loads first (the queue checks each recipient against it; audit
   * network-service-2), then the queue delivers what waits. Rows a stopped worker held during a
   * provider call go back to the queue first and are sent again with the same provider key. The queue
   * itself expires a row past its time (a proactive message after 24 h, anything after 3 days) or
   * about an opportunity that closed.
   */
  async start() {
    await this.scoped(async tx => this.applyCapital(await readCapitalChanges(tx, this.app.id, this.capitalCursor)));
    // spec/runtimeUnit.md, "Runtime follow-up depends on the adapter and whether the tick ran"
    if (startupPlan(!!this.adapter.enqueue) === "RepairProjection") { await this.projectNotifications(); return; }
    const recovered = (await this.adapter.recover?.()) ?? 0;
    if (recovered) this.host.log(`[restart] ${recovered} message(s) ${this.adapter.name === "eliza_cloud" ? "held for receipt lookup" : "go out again with the same provider key"} (${this.id})`);
    // One unit loads the state and the address book; its delivery drains the queue.
    await this.unitOfWork(() => undefined);
  }

  // ------------------------------------------------------------------ units of work
  /** The store the Network uses: every load starts a unit (fresh snapshot); every save writes the unit in the same transaction. */
  private serviceStore(): NetworkStore {
    return {
      load: async () => {
        this.unit = newUnit();
        await this.refresh();
        const state = await this.loadState(true);
        const backupIds = [...new Set([
          ...(state?.opps ?? []).flatMap(opp => opp.stage === "scheduled" && opp.backupVenueId ? [opp.backupVenueId] : []),
          ...(state?.meetups?.meetups ?? []).flatMap(meetup => !meetup.closed && meetup.backupVenueId ? [meetup.backupVenueId] : []),
        ])];
        const nowMs = this.clock.now();
        const upcomingMeetings = (state?.opps ?? [])
          .filter(opp => opp.stage === "scheduled" && !opp.workIntro && typeof opp.meetingAt === "number" && opp.meetingAt + 2 * HOUR > nowMs)
          .map(opp => opp.meetingAt!);
        const holdWindowStart = upcomingMeetings.length ? Math.min(...upcomingMeetings) : undefined;
        const holdWindowEnd = upcomingMeetings.length ? Math.max(...upcomingMeetings) + 2 * HOUR : undefined;
        await this.hydrateVenueContext(holdWindowStart, holdWindowEnd, backupIds).catch(e => {
          this.net.setVenueRuntimeContext({ venueCatalog: null });
          this.host.log(`[meetup] venue context hydration skipped (${this.id}): ${(e as Error).message}`);
        });
        await this.scoped(tx => this.view.load(tx));
        this.net.setGatheringRepeatSources([]);
        if (state?.matchingEnabled && this.matchingAllowed && this.id === "ntwrk:nyc" && this.host.accountsFor) {
          // A read failure must retry the unit. Only a successful scan may retire an unbooked source.
          const sources = await this.scoped(tx => currentGatheringRepeatSources(tx, this.host.accountsFor!(tx), this.app, this.clock.now(), state));
          this.net.setGatheringRepeatSources(sources);
        }
        await this.refreshInitialInviteReceipts(state);
        await this.refreshSendOutcomes(state);
        if (legacyIntentReconciliationDue(!!state, state?.legacyIntentRowsReconciled === true)) this.unit.legacyIntentState = state;
        // The registry's switch wins: a network whose matching is not allowed never matches, whatever was stored.
        if (state && matchingDisabledByRegistry(this.matchingAllowed)) state.matchingEnabled = false;
        return state;
      },
      save: async (state: NetworkState) => {
        const u = this.unit;
        await this.pg.save({ ...state, legacyIntentRowsReconciled: true }, async tx => {
          await this.checkGroupPlanVenueBookings(tx, state, u.events);
          if (u.bookingConsent?.confirmed) await this.checkBookingConsent(tx, u.bookingConsent);
          await this.writeUnit(tx, u, state);
          await this.view.saved(tx);
          if (u.reliability.length) await this.writeReliability(tx, u.reliability);
        });
        if (u.capitalChanges) this.applyCapital(u.capitalChanges);
        u.publishMilestones?.();
        this.invalidateSnapshotCache();
        if (u.recordedAges) this.recordedAges.push(...u.recordedAges);
        this.committed.push(...u.sends.filter(s => !u.collected.has(s.id)));
        if (u.pendingWorkIntros.length) this.pendingWorkIntros.push(...u.pendingWorkIntros);
        if (u.pendingVenueHoldPivots.length) this.pendingVenueHoldPivots.push(...u.pendingVenueHoldPivots);
        this.unit = newUnit();
      },
      withTickLock: fn => this.pg.withTickLock(fn),
      withLock: fn => this.pg.withLock(fn),
    };
  }

  private async checkGroupPlanVenueBookings(tx: SQL, state: NetworkState, events: readonly EventRow[]): Promise<void> {
    if (this.app.id !== "friends") return;
    const booked = new Set(events.filter(event => event.type === "meeting_scheduled" && event.payload.previousAt === undefined)
      .map(event => event.object_id));
    if (!booked.size) return;
    const venueIds = state.opps.flatMap(opp => {
      const plan = opp.plan;
      return booked.has(opp.id) && opp.stage === "scheduled" && plan && !plan.partner && !plan.eventId && plan.venueId
        ? [plan.venueId] : [];
    });
    if (!venueIds.length) return;
    const venues = await tx<{ status: string }[]>`
      select status from platform.venues where id in ${tx(venueIds)} order by id for share
    `;
    if (venues.some(venue => venue.status !== "active")) throw new Error("Group plan venue changed before commit");
  }

  /** Resolve each current probe or plan invitation from its exact provider record. */
  private async refreshProbeReplyReceipts(state: NetworkState | undefined): Promise<Set<string>> {
    const exactPlanIds = new Set<string>();
    if (!state) return exactPlanIds;
    const open = new Map(state.opps.filter(opp => !opp.plan && opp.stage === "probing").map(opp => [opp.id, opp]));
    const pending = state.members.flatMap(member => {
      const slot = member.awaiting;
      const opp = slot?.kind === "probe" && slot.oppId ? open.get(slot.oppId) : undefined;
      if (!slot || !opp) return [];
      if (!opp.status.some(([id, status]) => id === member.id && status === "probing")) return [];
      const formerInvite = opp.timeRetry?.includes(member.id) ? undefined
        : member.pendingAsks.find(invite => invite.kind === "probe" && invite.opportunityId === opp.id);
      return [{ key: probeReplyReceiptKey(opp.id, member.id, slot), id: slot.probeReceiptId ?? formerInvite?.deliveryId ?? null,
        member_id: member.id, opportunity_id: opp.id, opened_at: new Date(slot.at).toISOString(), plan: false }];
    });
    for (const member of state.members) {
      const ended = member.endedProbe;
      if (!ended || ended.told) continue;
      pending.push({ key: ended.receiptKey, id: ended.receiptId ?? null, member_id: member.id, opportunity_id: ended.oppId,
        opened_at: new Date(ended.sentAt).toISOString(), plan: !!ended.plan });
    }
    const members = new Map(state.members.map(member => [member.id, member]));
    for (const opp of state.opps) {
      if (!opp.plan || !opp.planRun || (opp.stage !== "probing" && opp.stage !== "scheduled")) continue;
      for (const memberId of opp.participants) {
        const member = members.get(memberId);
        const question = member?.awaiting;
        const sentAt = opp.sentAt?.[memberId] ?? (question?.kind === "probe" && question.oppId === opp.id ? question.at : undefined);
        if (opp.planRun.answers[memberId] !== "pending" || sentAt === undefined) continue;
        const slot = planProbeReceiptSlot(opp.id, sentAt, member);
        const replacement = opp.replacementFor ? replacementProbeKey(opp.id, memberId) : undefined;
        const id = replacement ?? slot.probeReceiptId ?? null;
        if (id) exactPlanIds.add(id);
        pending.push({ key: replacement ?? probeReplyReceiptKey(opp.id, memberId, slot), id,
          member_id: memberId, opportunity_id: opp.id, opened_at: new Date(slot.at).toISOString(), plan: true });
      }
    }
    if (!pending.length) return exactPlanIds;
    const rows = await this.scoped(tx => tx<{
      key: string; id: string; plan: boolean; matched: number; status: string; outbound_member_id: string | null;
      sent_at: Date | null; ended_at: Date | null; provider_message_id: string | null; in_doubt: boolean | null; ts: Date;
    }[]>`select probe.key,probe.plan,m.id,count(*) over (partition by probe.key)::int as matched,
        coalesce(o.status,m.status) as status,o.member_id as outbound_member_id,o.sent_at,o.ended_at,o.provider_message_id,o.in_doubt,m.ts
      from jsonb_to_recordset(${pending}::jsonb) as probe(key text,id text,member_id text,opportunity_id text,opened_at timestamptz,plan boolean)
      join network.messages m on m.app_id=${this.app.id} and m.member_id=probe.member_id and m.opportunity_id=probe.opportunity_id
        and m.direction='outbound' and (case when probe.plan then m.type='plan_probe' else m.type in ('probe','scheduling') end)
        and (m.id=probe.id or (probe.id is null and m.ts=probe.opened_at))
      left join platform.outbound o on o.app_id=m.app_id and o.id=m.id and o.member_id=m.member_id
        and (not probe.plan or (o.opportunity_id=m.opportunity_id and o.kind='proactive'))`);
    for (const row of rows) {
      if (row.plan) exactPlanIds.add(row.id);
      if (row.matched !== 1) continue;
      const acceptedAt = row.outbound_member_id && /^(accepted|sent|delivered|read)$/.test(row.status) ? row.sent_at
        : this.adapter.name === "dry_run" && row.status === "dry_run" ? row.ts : undefined;
      const receipt: InitialInviteReceipt | undefined = acceptedAt ? { kind: "accepted", at: acceptedAt.getTime() }
        : row.plan && row.outbound_member_id && row.ended_at && row.sent_at === null && row.provider_message_id === null
          && row.in_doubt === false && row.status !== "failed_unknown" && row.status !== "parked_leak_review" && NOT_SENT.test(row.status)
          ? { kind: "not_sent" } : undefined;
      if (!receipt) continue;
      this.initialInviteReceipts.set(row.key, receipt);
      // The attention ledger may be tracking the same invitation by its raw message ID.
      if (row.plan) this.initialInviteReceipts.set(row.id, receipt);
    }
    return exactPlanIds;
  }

  /**
   * The outcome of each send on a member's streak. "not_sent" only for a row that ended without a send time,
   * a provider id or doubt, for a passing reason: expired, suppressed, over the person cap, or failed after the
   * provider's retries ran out. A parked, blocked or unknown row stays open (counted), so a number that cannot
   * be reached still meets the streak. A streak saved before the id lists existed is reconciled once from the
   * Network's own stored sends since the reset (legacyStreakCredits).
   */
  private async refreshSendOutcomes(state: NetworkState | undefined) {
    this.sendOutcomes.clear();
    this.legacyUnsent.clear();
    const members = state?.members ?? [];
    const owner = new Map(members.flatMap(member =>
      [...(member.outboundIds ?? []), ...(member.unsolIds ?? [])].map(id => [id, member.id] as const)));
    const legacy = members.filter(member => (member.outboundIds === undefined && (member.outbound ?? 0) > 0)
      || (member.unsolIds === undefined && (member.unsolStreak ?? 0) > 0));
    if (!owner.size && !legacy.length) return;
    if (owner.size) {
      const rows = await this.scoped(tx => tx<SendOutcomeRow[]>`select id,member_id,status,sent_at,ended_at,provider_message_id,in_doubt,last_error
        from platform.outbound where app_id=${this.app.id} and id=any(${tx.array([...owner.keys()], "TEXT")})`);
      for (const row of rows) {
        const outcome = sendOutcome(row);
        if (outcome && row.member_id === owner.get(row.id)) this.sendOutcomes.set(row.id, outcome);
      }
    }
    if (legacy.length) {
      const since = legacy.map(member => {
        const unsol = Object.values(member.unsol ?? {}).flat().sort((a, b) => b - a).slice(0, member.unsolStreak ?? 0);
        return { member_id: member.id, since: new Date(Math.min(member.lastInbound + 1, ...unsol)).toISOString() };
      });
      const rows = await this.scoped(tx => tx<(SendOutcomeRow & { ts: Date; message_member_id: string })[]>`select m.member_id as message_member_id,m.ts,
          o.id,o.member_id,o.status,o.sent_at,o.ended_at,o.provider_message_id,o.in_doubt,o.last_error
        from jsonb_to_recordset(${since}::jsonb) as legacy(member_id text,since timestamptz)
        join network.messages m on m.app_id=${this.app.id} and m.member_id=legacy.member_id and m.direction='outbound'
          and not m.system and m.ts>=legacy.since
        left join platform.outbound o on o.app_id=m.app_id and o.id=m.id and o.member_id=m.member_id`);
      for (const member of legacy) {
        const own = rows.filter(row => row.message_member_id === member.id)
          .map(row => ({ at: row.ts.getTime(), unsent: row.id !== null && sendOutcome(row) === "not_sent" }));
        this.legacyUnsent.set(member.id, legacyStreakCredits(member, own));
      }
    }
  }

  private async loadBookingReceipts(notices: Parameters<typeof currentBookingReceipts>[2]) {
    const missing = notices.filter(({ oppId, memberId, revision }) =>
      !this.initialInviteReceipts.has(bookingNoticeReceiptKey(oppId, memberId, revision)));
    if (!missing.length) return;
    const receipts = await this.scoped(tx => currentBookingReceipts(tx, this.app.id, missing));
    const now = this.clock.now();
    for (const [index, receipt] of receipts) {
      const at = receipt?.sent_at?.getTime();
      if (!receipt || at === undefined || !bookingNoticeReceived(receipt.status, at, now)) continue;
      const { oppId, memberId, revision } = missing[index]!;
      this.initialInviteReceipts.set(bookingNoticeReceiptKey(oppId, memberId, revision), { kind: "accepted", at });
    }
  }

  /** Read receipts for exact committed sends whose acceptance is still unresolved in Network state. */
  private async refreshInitialInviteReceipts(state: NetworkState | undefined) {
    this.initialInviteReceipts.clear();
    const exactPlanIds = await this.refreshProbeReplyReceipts(state);
    const gathering = new Map((state?.opps ?? []).filter(opp => opp.gatheringRepeat && opp.stage === "probing").map(opp => [opp.id, opp]));
    const exactReplies = new Map<string, { key: string; memberId: MemberId; oppId: string | null;
      type: "scheduling" | "reminder" | "feedback_request" | "crew_offer" }>();
    const now = this.clock.now();
    if ((isDatingDomain(this.app.id) || isBusinessDomain(this.app.id)) && state) {
      const introductions = isDatingDomain(this.app.id) ? pendingSlopIntroductions(state.opps, state.interactions)
        : state.opps.filter(opp => opp.seat && opp.seatAcceptedAt === undefined && opp.meetingAt !== undefined
          && (opp.stage === "scheduled" || (opp.stage === "done" && !opp.finalized)));
      const originalNotices = introductions.flatMap(opp =>
        opp.participants.map(memberId => ({ oppId: opp.id, memberId, revision: 0, lane: null })));
      await this.loadBookingReceipts(originalNotices);
    }
    const bookingReceiptsNeeded = (state?.opps ?? []).filter(opp => {
      if (opp.seat || opp.meetingAt === undefined) return false;
      const elapsed = now - opp.meetingAt;
      if (opp.stage === "scheduled" && opp.review?.decision === "approve" && !opp.review.invalidated
        && lateArrivalRosterReady(isLateArrivalPairBooking(opp), new Set(opp.participants).size) && lateArrivalWindow(-elapsed)) return true;
      if (opp.stage !== "done" && !(opp.stage === "scheduled" && elapsed >= feedbackDelayMs)) return false;
      const everyoneResponded = opp.participants.every(id => !opp.status.some(([member, status]) => member === id && status === "yes") || !!opp.post?.[id]);
      return canResolveAttendance(restoreAttendance(!!opp.finalized), elapsed >= settlementDelayMs, everyoneResponded);
    });
    if (bookingReceiptsNeeded.length) await this.scoped(async tx => {
      for (const opp of bookingReceiptsNeeded) for (const [id, at] of await this.bookingNoticeReceipts(tx, opp, now)) {
        this.initialInviteReceipts.set(bookingNoticeReceiptKey(opp.id, id, opp.scheduleRevision), { kind: "accepted", at });
      }
    });
    for (const opp of state?.opps ?? []) {
      const feedbackAnchor = opp.workIntro ? (opp.workIntro.followupDueAt ?? opp.meetingAt) : opp.meetingAt;
      if (opp.stage === "done" && feedbackAnchor !== undefined) {
        for (const [memberId, status] of opp.status) {
          if (status !== "yes") continue;
          const needsSettlementReceipt = !opp.finalized && !opp.post?.[memberId];
          const canAnswer = opp.workIntro
            ? now >= feedbackAnchor && now - feedbackAnchor < settlementDelayDays * DAY
            : meetingFeedbackCandidate(true, true, opp.feedbackFrom.includes(memberId), now - feedbackAnchor);
          if (!needsSettlementReceipt && !canAnswer) continue;
          const key = meetingFeedbackKey(opp.id, memberId, opp.scheduleRevision);
          exactReplies.set(key, { key, memberId, oppId: opp.id, type: "feedback_request" });
        }
      }
      const draft = opp.reschedule;
      if (!draft || opp.stage !== "scheduled") continue;
      for (const memberId of draft.offered) {
        const key = rescheduleOfferKey(draft, memberId);
        exactReplies.set(opp.lane === "Cofounder" ? cofounderRevealDeliveryId(key) : key, { key, memberId, oppId: opp.id, type: "scheduling" });
      }
    }
    const gatheringIds: string[] = [];
    const ids = (state?.members ?? []).flatMap(member => {
      const pending = member.pendingAsks.flatMap(invite => invite.deliveryId !== undefined && invite.acceptedAt === undefined
        && !exactPlanIds.has(invite.deliveryId) ? [invite.deliveryId] : []);
      const awaiting = member.awaiting;
      if (awaiting?.kind === "booked" && awaiting.oppId && awaiting.bookedCheckIn) {
        const key = bookedReminderKey("day-of-checkin", awaiting.oppId, member.id, awaiting.bookedCheckIn.revision);
        exactReplies.set(key, { key, memberId: member.id, oppId: awaiting.oppId, type: "reminder" });
      }
      if (awaiting?.kind === "crew" && awaiting.crewOfferReceiptId) {
        const key = awaiting.crewOfferReceiptId;
        exactReplies.set(key, { key, memberId: member.id, oppId: null, type: "crew_offer" });
      }
      const repeat = awaiting?.kind === "probe" && awaiting.oppId ? gathering.get(awaiting.oppId) : undefined;
      if (repeat) gatheringIds.push(gatheringRepeatProbeKey(repeat.id, member.id, !!repeat.timeRetry?.includes(member.id)));
      const survey = member.interruptionSurvey;
      if (survey?.sentAt !== undefined) pending.push(interruptionFeedbackKey(this.app.id, member.id, survey.opportunityId));
      return pending;
    });
    if (!ids.length && !gatheringIds.length && !exactReplies.size) return;
    const rows = await this.scoped(tx => tx<StoredSendReceipt[]>`select m.id,m.member_id,m.opportunity_id,m.type,o.member_id as outbound_member_id,o.sent_at,
      coalesce(o.status, m.status) as status,
      case when o.id is null then m.ts else o.sent_at end as accepted_at
      from network.messages m left join platform.outbound o on o.app_id = m.app_id and o.id = m.id
      where m.app_id=${this.app.id} and m.direction='outbound' and (
        (m.id=any(${tx.array(ids, "TEXT")}) and m.proactive) or
        (m.id=any(${tx.array(gatheringIds, "TEXT")}) and m.type in ('probe','scheduling')) or
        (m.id=any(${tx.array([...exactReplies.keys()], "TEXT")}) and m.type in ('scheduling','reminder','feedback_request','crew_offer')))`);
    for (const row of rows) {
      const exact = exactReplies.get(row.id);
      if (exact && (row.type !== exact.type || row.member_id !== exact.memberId || row.outbound_member_id !== exact.memberId
        || row.opportunity_id !== exact.oppId)) continue;
      // Replies to check-ins, feedback prompts, crew offers and reschedule offers require exact acceptance.
      const acceptedAt = exact ? row.sent_at : row.accepted_at;
      if (acceptedAt && /^(accepted|sent|delivered|read)$/.test(row.status)) {
        this.initialInviteReceipts.set(exact?.key ?? row.id, { kind: "accepted", at: acceptedAt.getTime() });
      } else if (!exact && row.status !== "parked_leak_review" && (row.status === "dry_run" || NOT_SENT.test(row.status))) {
        this.initialInviteReceipts.set(row.id, { kind: "not_sent" });
      }
    }
  }

  async hydrateVenueContext(windowStart?: number, windowEnd?: number, bookedBackupIds: readonly string[] = []): Promise<{
    venues: readonly VenueRecord[];
    memberVenueHistory: ReadonlyMap<MemberId, MemberVenueHistory>;
    concurrentHeadcountByVenue: Record<string, number>;
  }> {
    const now = this.clock.now();
    const start = windowStart ?? now;
    const end = windowEnd ?? now + 4 * 3_600_000;
    const memberIds = this.snap?.members.map(m => m.id) ?? [];
    const [venueCatalog, history] = await Promise.all([
      this.meetup.venueCatalogSnapshot(this.city, bookedBackupIds),
      memberIds.length ? this.meetup.listMemberVenueHistory(this.app.id, memberIds) : Promise.resolve(new Map<string, MemberVenueHistory>()),
    ]);
    const venues = [...venueCatalog.values()].filter((venue): venue is VenueRecord => venue !== null);
    const headcounts = venues.length
      ? await this.meetup.activeVenueConcurrentHeadcounts(venues.map(v => v.id), start, end)
      : {};
    this.activeVenues = venues;
    this.memberVenueHistory = history;
    this.concurrentHeadcounts = headcounts;
    const mapped = new Map<MemberId, { visited: readonly string[]; rejected: readonly string[] }>();
    for (const [id, h] of history) mapped.set(id, { visited: h.visitedVenueIds, rejected: h.rejectedVenueIds });
    this.net.setVenueRuntimeContext({
      venues,
      venueCatalog,
      memberVenueHistory: mapped,
      concurrentHeadcountByVenue: headcounts,
    });
    return { venues, memberVenueHistory: history, concurrentHeadcountByVenue: headcounts };
  }

  invalidateSnapshotCache() {
    this.snapDirty = true;
    this.snapCache = undefined;
  }

  private nextSnapshotBoundary(snapshot: WorldSnapshot, now: number): number {
    let until = now + 2_000;
    const nextUtcDay = (Math.floor(now / DAY) + 1) * DAY;
    const nextEarliestDay = (Math.floor((now - 12 * HOUR) / DAY) + 1) * DAY + 12 * HOUR;
    const nextLatestDay = (Math.floor((now + 14 * HOUR) / DAY) + 1) * DAY - 14 * HOUR;
    const nextDay = Math.min(nextUtcDay, nextEarliestDay, nextLatestDay);
    if (nextDay < until) until = nextDay;
    for (let i = 0; i < snapshot.facets.length; i++) {
      const f = snapshot.facets[i]!;
      if (f.validFrom !== undefined && f.validFrom > now && f.validFrom < until) until = f.validFrom;
      if (f.validTo !== undefined && f.validTo >= now && f.validTo < until) until = f.validTo + 1;
    }
    for (let i = 0; i < snapshot.presence.length; i++) {
      const p = snapshot.presence[i]!;
      if (p.from !== undefined && p.from > now && p.from < until) until = p.from;
      if (p.to !== undefined && p.to > now && p.to < until) until = p.to;
    }
    if (snapshot.events) {
      for (let i = 0; i < snapshot.events.length; i++) {
        const e = snapshot.events[i]!;
        if (e.start > now && e.start < until) until = e.start;
        if (e.end > now && e.end < until) until = e.end;
      }
    }
    return until;
  }

  private async refresh() {
    const app = this.app.id, now = this.clock.now(), homes = this.cities;
    await this.scoped(async tx => {
      const [probe] = await tx<{ snap: string; xid: string | null }[]>`select pg_current_snapshot()::text as snap, pg_current_xact_id_if_assigned()::text as xid`;
      const cached = this.snapCache;
      if (!this.snapDirty && cached && probe && probe.xid === null && probe.snap === cached.pgSnapshot && now >= cached.clockNow && now < cached.validUntil) {
        this.snap = cached.snap.now === now ? cached.snap : { ...cached.snap, now };
        this.joinedInviteeNames = cached.joinedInviteeNames;
        this.addrToMember = cached.addrToMember;
        this.memberToAddr = cached.memberToAddr;
        this.memberToEmail = cached.memberToEmail;
        this.reliabilityPeople = cached.reliabilityPeople;
        return;
      }
      const [snapshot, names, legacy, platform, emails] = await Promise.all([
        loadSnapshot(tx, now, { app, city: this.city, homeCities: homes, includeMaturedSignup: true, includeTeenPairClaims: true }),
        tx<(AgeRow & { id: string; invited_by: string; name: string | null })[]>`select i.id,i.invited_by,i.name,a.age as matching_age,
            ((i.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not a.signup_age_observed) as age_missing, ${birthColumns(tx)}
          from network.members i join network.members v on v.app_id=i.app_id and v.id=i.invited_by
          join platform.matching_ages a on a.app_id=i.app_id and a.member_id=i.id
          left join platform.people p on p.id=i.person_id
          where i.app_id=${app} and v.home_city in ${tx([...homes])} and i.home_city not in ${tx([...homes])}
            and i.joined_at>${new Date(now - inviteJoinNoticeLifetimeMs)} and i.account_status='active' and not i.opted_out order by i.id`,
        tx`select ci.member_id, ci.address, m.home_city from network.channel_identities ci
          join network.members m on m.app_id = ci.app_id and m.id = ci.member_id
          where ci.app_id = ${app} and ci.channel in ('imessage', 'sms') and m.person_id is null
            and not exists (select 1 from platform.phone_identities ph where ph.e164 = ci.address)
            and m.account_status not in ('invited', 'removed') order by ci.is_primary desc, ci.member_id`,
        tx<{ member_id: MemberId; address: string; home_city: string; person_id: string }[]>`
          select m.id as member_id, ph.e164 as address, m.home_city, m.person_id::text from network.members m join platform.phone_identities ph on ph.person_id = m.person_id
          where m.app_id = ${app} and m.account_status not in ('invited', 'removed') and ph.hold is null order by m.id`,
        tx`select ci.member_id, ci.address, m.home_city from network.channel_identities ci
          join network.members m on m.app_id = ci.app_id and m.id = ci.member_id
          where ci.app_id = ${app} and ci.channel = 'email'
            and m.account_status not in ('invited', 'removed') order by ci.is_primary desc, ci.member_id`,
      ]);
      const joinedInviteeNames = new Map(names.filter(row => canBeMatched(effectiveAgeOf(row, now))).flatMap(row => {
        const first = row.name?.trim().split(/\s+/)[0];
        return first ? [[`${row.invited_by}\0${row.id}`, first] as const] : [];
      }));
      const addrToMember = new Map<string, MemberId>();
      const memberToAddr = new Map<MemberId, string>();
      const memberToEmail = new Map<MemberId, string>();
      for (const r of [...platform, ...legacy] as any[]) {
        if (!this.cities.includes(r.home_city)) continue;
        const a = normalizeAddress(r.address);
        if (!addrToMember.has(a)) addrToMember.set(a, r.member_id);
        if (!memberToAddr.has(r.member_id)) memberToAddr.set(r.member_id, a);
      }
      for (const r of emails as any[]) {
        if (!this.cities.includes(r.home_city)) continue;
        const email = String(r.address ?? "").trim().toLowerCase();
        if (email && !memberToEmail.has(r.member_id)) memberToEmail.set(r.member_id, email);
      }
      this.snap = snapshot;
      this.joinedInviteeNames = joinedInviteeNames;
      this.addrToMember = addrToMember;
      this.memberToAddr = memberToAddr;
      this.memberToEmail = memberToEmail;
      this.reliabilityPeople = new Map(platform.map(row => [row.member_id, row.person_id]));
      if (probe && probe.xid === null) {
        this.snapCache = {
          snap: snapshot,
          joinedInviteeNames,
          addrToMember,
          memberToAddr,
          memberToEmail,
          reliabilityPeople: this.reliabilityPeople,
          pgSnapshot: probe.snap,
          clockNow: now,
          validUntil: this.nextSnapshotBoundary(snapshot, now),
        };
        this.snapDirty = false;
      } else {
        this.invalidateSnapshotCache();
      }
    });
  }

  async identities() {
    this.invalidateSnapshotCache();
    const [legacy, platform, emails] = await this.scoped(async tx => [
      await tx`select ci.member_id, ci.address, m.home_city from network.channel_identities ci
        join network.members m on m.app_id = ci.app_id and m.id = ci.member_id
        where ci.app_id = ${this.app.id} and ci.channel in ('imessage', 'sms') and m.person_id is null
          and not exists (select 1 from platform.phone_identities ph where ph.e164 = ci.address)
          and m.account_status not in ('invited', 'removed') order by ci.is_primary desc, ci.member_id`,
      await tx`select m.id as member_id, ph.e164 as address, m.home_city from network.members m join platform.phone_identities ph on ph.person_id = m.person_id
        where m.app_id = ${this.app.id} and m.account_status not in ('invited', 'removed') and ph.hold is null order by m.id`,
      await tx`select ci.member_id, ci.address, m.home_city from network.channel_identities ci
        join network.members m on m.app_id = ci.app_id and m.id = ci.member_id
        where ci.app_id = ${this.app.id} and ci.channel = 'email'
          and m.account_status not in ('invited', 'removed') order by ci.is_primary desc, ci.member_id, ci.address`,
    ]);
    this.addrToMember.clear(); this.memberToAddr.clear(); this.memberToEmail.clear();
    for (const r of [...platform, ...legacy] as any[]) {
      if (!this.cities.includes(r.home_city)) continue;
      const a = normalizeAddress(r.address);
      if (!this.addrToMember.has(a)) this.addrToMember.set(a, r.member_id);
      if (!this.memberToAddr.has(r.member_id)) this.memberToAddr.set(r.member_id, a);
    }
    for (const r of emails as any[]) {
      if (!this.cities.includes(r.home_city)) continue;
      const email = typeof r.address === "string" ? r.address.trim() : "";
      if (email.includes("@") && !this.memberToEmail.has(r.member_id)) this.memberToEmail.set(r.member_id, email);
    }
  }

  /** Address to member of this app (E.164 or Apple ID, normalized), from the last refresh. */
  memberOf = (address: string): MemberId | undefined => this.addrToMember.get(normalizeAddress(address));
  addressOf = (id: MemberId): string | undefined => this.memberToAddr.get(id);
  emailOf = (id: MemberId): string | undefined => this.memberToEmail.get(id);

  signedMemberTurn(memberId: MemberId, messageId?: string): boolean {
    const turn = this.host.inboundTurn?.();
    return !!turn && turn.app === this.app.id && turn.memberId === memberId && (messageId === undefined || `in:${turn.id.slice(4)}` === messageId)
      && normalizeAddress(this.addressOf(memberId) ?? "") === normalizeAddress(turn.from);
  }

  private context(): NetworkContext {
    const ev = (rec: unknown) => { const e = eventOf(rec as RunRecord); if (e) this.unit.events.push(e); };
    return {
      clock: this.clock,
      send: (memberId, body, o) => {
        const t = this.clock.now();
        const meta = o?.meta ?? {};
        const baseId = o?.idempotencyKey ?? `${memberId}:${t}:${this.nonce}${++this.seq}`;
        const oppId = meta.proposalId ?? meta.probe?.key;
        const cofounderContact = !!oppId && this.net.opps.get(oppId)?.lane === "Cofounder"
          && (meta.type === "probe" || meta.type === "scheduling" || meta.type === "proposal");
        const id = cofounderContact ? (meta.type === "proposal" || bookedUpdateKey(baseId)
          ? cofounderRevealDeliveryId(baseId) : `${cofounderDeliveryIdPrefix}probe:${baseId}`)
          : meta.privateInviteVouch && !meta.approvedInviteLink ? `invite-vouch:${baseId}` : baseId;
        const turn = this.host.inboundTurn?.();
        const causal = !cofounderContact && turn?.app === this.app.id && turn.memberId === memberId && o?.reply === true
          && normalizeAddress(this.memberToAddr.get(memberId) ?? "") === normalizeAddress(turn.from);
        const pendingInvite = this.unit.memberInvitation;
        if (meta.approvedInviteLink) {
          if (!causal || pendingInvite?.status !== "issued" || pendingInvite.referral.inviterMemberId !== memberId || pendingInvite.url !== meta.approvedInviteLink) {
            throw new Error("Invitation reply has no matching signed issuer");
          }
          (this.unit.collectedPublicLinks ??= new Map()).set(id, [pendingInvite.url]);
        }
        if (meta.privateInviteVouch && !causal) throw new Error("Private invitation text requires its signed member reply");
        const type = meta.homeHelpConsentFor ? "home_help_consent" : meta.approvedInviteLink ? "member_invitation" : meta.privateInviteVouch
          ? pendingInvite?.status === "review" ? "member_invitation_review" : "member_invitation_vouch"
          : this.unit.privateHomeHelpTurn && causal ? "bounded_home_help" : meta.type;
        if (causal) this.unit.collected.add(id);
        this.unit.sends.push({
          id, memberId, to: this.memberToAddr.get(memberId), body,
          // "reply" only when the Network says so (send(): never a proactive send, a growth ask, a
          // re-engagement or a check-in), so the queue's quiet hours and caps still apply to those.
          // "safety" keeps hold and safety notices outside quiet hours and caps even outside a turn.
          kind: runtimeOutboundKind(!!o?.reply, causal, this.replyingTo === memberId, !!meta.safety, !!meta.proactive),
          // A probe names its opportunity only in meta.probe (anonymous to the member); the row links it either way.
          ...(meta.invitationJoins ? { invitationJoins: meta.invitationJoins } : {}),
          ...(type === "proposal" && meta.booked && meta.participants?.length ? { bookingRoster: [...meta.participants] } : {}),
          type, oppId, proactive: !!meta.proactive, system: false, ts: t,
        });
        return { id, ts: t, direction: "outbound", channel: "imessage", from: "network", to: memberId, memberId, body, status: causal ? "collected" : "delivered", meta } satisfies SimMessage;
      },
      initialInviteReceipt: id => this.initialInviteReceipts.get(id),
      sendOutcome: id => this.sendOutcomes.get(id),
      legacyUnsent: id => this.legacyUnsent.get(id),
      snapshot: () => this.snap ?? { now: this.clock.now(), members: [], facets: [], intents: [], presence: [], edges: [], recentProposals: [] },
      verifiedJoinedInviteeName: (inviter, invitee) => this.joinedInviteeNames.get(`${inviter}\0${invitee}`),
      // A proposal record has no oracle in production; eventOf reads only the proposal and the source.
      recordProposal: (proposal, source = "network") => ev({ t: this.clock.now(), type: "proposal", source, proposal }),
      recordMeeting: m => {
        const consent = this.unit.bookingConsent;
        if (consent?.opportunityId === m.proposalId) consent.confirmed = [...m.participants];
        ev({ t: this.clock.now(), type: "meeting_scheduled", meetingId: m.proposalId, proposalId: m.proposalId,
          participants: m.participants, at: m.at, city: m.city, ...(m.previousAt === undefined ? {} : { previousAt: m.previousAt }) });
        return m.proposalId;
      },
      recordBlock: (from, to) => { this.unit.blocks.push([from, to]); ev({ t: this.clock.now(), type: "block", from, to }); },
      log: (kind, detail) => ev({ t: this.clock.now(), type: "network_log", kind, detail }),
      queueStandingIntentChange: change => { this.unit.standingIntents.push(change); },
    };
  }

  /** A system send (keyword confirmations, the link notice) in the current unit. It does not go through the Network. */
  system(memberId: MemberId, id: string, body: string, kind: Outbound["kind"] = "compliance", type = "system", mediaUrls?: string[]) {
    const turn = this.host.inboundTurn?.();
    if (turn?.app === this.app.id && turn.memberId === memberId && (kind === "reply" || kind === "compliance")
      && normalizeAddress(this.memberToAddr.get(memberId) ?? "") === normalizeAddress(turn.from)) this.unit.collected.add(id);
    this.unit.sends.push({ id, memberId, to: this.memberToAddr.get(memberId), body, ...(mediaUrls?.length ? { mediaUrls } : {}), kind, type, proactive: false, system: true, ts: this.clock.now() });
  }

  uniqueId(key: string): string {
    return `${key}:${this.nonce}${++this.seq}`;
  }

  private replyGuardCache = new Map<string, LeakGuard>();

  private cachedReplyGuard(memberId: MemberId): LeakGuard {
    const src = this.net.leakSources([memberId]);
    const key = JSON.stringify([memberId, src.forbidden ?? [], src.facts ?? [], src.canaries ?? []]);
    const hit = this.replyGuardCache.get(key);
    if (hit) {
      this.replyGuardCache.delete(key);
      this.replyGuardCache.set(key, hit);
      return hit;
    }
    const guard = new LeakGuard({ ...src, canaryShapes: true, contacts: true });
    if (this.replyGuardCache.size >= 128) {
      const oldest = this.replyGuardCache.keys().next().value;
      if (oldest !== undefined) this.replyGuardCache.delete(oldest);
    }
    this.replyGuardCache.set(key, guard);
    return guard;
  }

  guardedSystemReply(memberId: MemberId, id: string, body: string, type: string, publicLinks: readonly string[] = []): boolean {
    if (this.cachedReplyGuard(memberId).check(body, { exceptOwner: memberId, contacts: true, contactAllow: publicLinks }).length) {
      this.host.log(`[alert] a ${type} text failed the leak guard (${this.id}, ${id})`);
      return false;
    }
    this.system(memberId, id, body, "reply", type);
    if (publicLinks.length) (this.unit.collectedPublicLinks ??= new Map()).set(id, publicLinks);
    return true;
  }

  checkProactiveExternalFallback(memberId: MemberId, body: string, publicLinks: readonly string[]): string[] {
    return this.cachedReplyGuard(memberId).check(body, {
      exceptOwner: memberId,
      contacts: true,
      contactAllow: publicLinks,
    });
  }

  registerColdStartLinks(id: string, links: readonly string[]): void {
    const clean = [...new Set(links.map(l => l.trim()).filter(Boolean))];
    if (!clean.length) return;
    if (this.coldStartLinks.size >= 512) {
      const oldest = this.coldStartLinks.keys().next().value;
      if (oldest !== undefined) this.coldStartLinks.delete(oldest);
    }
    this.coldStartLinks.set(id, clean);
  }

  async approvedColdStartLinks(id: string, memberId: MemberId | undefined, text: string): Promise<string[]> {
    const remembered = this.coldStartLinks.get(id);
    if (remembered?.length) {
      return remembered.filter(link => text.includes(link));
    }
    if (!memberId) return [];
    try {
      const shownRows = await this.scoped(tx => tx<{ rec_id: string }[]>`
        select distinct rec_id from network.external_rec_feedback
        where app_id = ${this.app.id} and member_id = ${memberId} and action = 'shown'
          and created_at >= ${new Date(this.clock.now() - 2 * DAY)}
        limit 25
      `);
      if (!shownRows.length) return [];
      const shownIds = new Set(shownRows.map(r => r.rec_id));
      const cacheRows = await this.host.sql<{ items: unknown }[]>`
        select items from platform.external_rec_cache
        where app_id = ${this.app.id} and city = ${this.city}
        order by fetched_at desc limit 10
      `;
      const allowed: string[] = [];
      for (const row of cacheRows) {
        const list = Array.isArray(row.items) ? row.items : typeof row.items === "string" ? (JSON.parse(row.items) as unknown[]) : [];
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const rec = item as { id?: unknown; url?: unknown };
          if (typeof rec.id === "string" && shownIds.has(rec.id) && typeof rec.url === "string" && rec.url && text.includes(rec.url) && !allowed.includes(rec.url)) {
            allowed.push(rec.url);
          }
        }
      }
      return allowed;
    } catch {
      return [];
    }
  }

  /** A directly requested result for this signed member. Source links grant only a per-reply contact exception. */
  collectedMemberReply(memberId: MemberId, id: string, body: string,
    type: "solo_events" | "contribution_history" | "member_invitation_vouch" | "exchange" | "external_fallback" | "member_tags" | AtomicReplyReason, publicLinks: readonly string[] = []) {
    const turn = this.host.inboundTurn?.();
    if (turn?.app !== this.app.id || turn.memberId !== memberId
      || normalizeAddress(this.addressOf(memberId) ?? "") !== normalizeAddress(turn.from)) return;
    const reasons = this.cachedReplyGuard(memberId).check(body, { exceptOwner: memberId, contacts: true, contactAllow: publicLinks });
    if (reasons.length) {
      this.host.log(`[alert] a ${type} reply failed the leak guard (${this.id}, ${id})`);
      return;
    }
    this.system(memberId, id, body, "reply", type);
    if (publicLinks.length) (this.unit.collectedPublicLinks ??= new Map()).set(id, publicLinks);
  }

  /** Remove old copies that could otherwise restore a saved facet in the next matching run. */
  async clearProfileFactProjections(tx: SQL, memberId: MemberId, { fact, change, previousTags }: AppliedProfileFactEdit) {
    const app = this.app.id;
    if (fact.signupInterest && change.kind !== "scope") {
      const [membership] = await tx<{ interests: unknown }[]>`select profile->'interests' as interests from platform.memberships
        where app_id=${app} and member_id=${memberId} for update`;
      if (Array.isArray(membership?.interests) && membership.interests.includes(fact.value)) {
        const interests = membership.interests.flatMap(interest => interest !== fact.value ? [interest]
          : change.kind === "correct" ? [change.value] : []);
        await tx`update platform.memberships set profile=profile || ${{ interests: [...new Set(interests)] }}::jsonb
          where app_id=${app} and member_id=${memberId}`;
      }
    }
    const clearsLearned = previousTags.length > 0 && (fact.kind === "interest" || fact.kind === "skill");
    const clearsStanding = change.kind !== "scope" || change.scope === "agent_private";
    if (!clearsLearned && !clearsStanding) return;
    // PgStore has serialized this unit's state. The city lock stays held through the update.
    const [row] = await tx<{ state: NetworkState }[]>`select state from network.network_state where id=${this.id} for update`;
    if (!row) return;
    const state = row.state;
    let changed = false;
    if (clearsLearned) {
      const member = state.members.find(candidate => candidate.id === memberId);
      const field = fact.kind === "interest" ? "interests" : "skills";
      if (member) {
        const remaining = member.learned[field].filter(tag => !previousTags.includes(tag));
        changed = remaining.length !== member.learned[field].length;
        member.learned[field] = remaining;
      }
    }
    if (clearsStanding && state.memberStanding?.length) {
      const remaining = state.memberStanding.filter(entry => entry.memberId !== memberId
        || !entry.evidenceIds.includes(standingEvidenceKey(app, memberId, entry.lane, entry.side, fact.id)));
      if (remaining.length !== state.memberStanding.length) {
        if (remaining.length) state.memberStanding = remaining;
        else delete state.memberStanding;
        changed = true;
      }
    }
    if (changed) {
      await tx`update network.network_state set state=${state}::jsonb where id=${this.id}`;
      this.invalidateSnapshotCache();
    }
  }

  async clearMemberTagProjections(tx: SQL, memberId: MemberId, tagId: string) {
    const app = this.app.id;
    const matches = (tag: string) => canonicalizeLegacyTag(tag) === tagId;
    const facets = await tx<{ id: string; kind: string; value: string; tags: string[]; source: string | null }[]>`
      select id, kind, value, tags, source from network.facets
      where app_id=${app} and member_id=${memberId} order by id`;
    for (const facet of facets) {
      const remaining = facet.tags.filter(tag => !matches(tag));
      if (remaining.length === facet.tags.length) continue;
      const valueTag = canonicalizeTagInput(facet.value)?.tagId ?? canonicalizeLegacyTag(facet.value);
      if (remaining.length === 0 && valueTag === tagId && (facet.kind === "interest" || facet.kind === "skill" || facet.kind === "trait")) {
        await tx`delete from network.facets where app_id=${app} and member_id=${memberId} and id=${facet.id}`;
      } else {
        await tx`update network.facets set tags=${tx.array(remaining, "TEXT")}, revision=revision+1
          where app_id=${app} and member_id=${memberId} and id=${facet.id}`;
      }
    }
    const [membership] = await tx<{ interests: unknown }[]>`select profile->'interests' as interests from platform.memberships
      where app_id=${app} and member_id=${memberId} for update`;
    if (Array.isArray(membership?.interests)) {
      const interests = membership.interests.filter(interest => typeof interest !== "string"
        || (canonicalizeTagInput(interest)?.tagId !== tagId && canonicalizeLegacyTag(interest) !== tagId));
      if (interests.length !== membership.interests.length) {
        await tx`update platform.memberships set profile=profile || ${{ interests: [...new Set(interests)] }}::jsonb
          where app_id=${app} and member_id=${memberId}`;
      }
    }
    const [row] = await tx<{ state: NetworkState }[]>`select state from network.network_state where id=${this.id} for update`;
    if (!row) return;
    const member = row.state.members.find(candidate => candidate.id === memberId);
    if (!member) return;
    let changed = false;
    for (const field of ["interests", "skills"] as const) {
      const remaining = member.learned[field].filter(tag => !matches(tag));
      if (remaining.length !== member.learned[field].length) {
        member.learned[field] = remaining;
        changed = true;
      }
    }
    if (changed) {
      await tx`update network.network_state set state=${row.state}::jsonb where id=${this.id}`;
      this.invalidateSnapshotCache();
    }
  }

  private async writeTeenPairAvoidance(tx: SQL, changes: readonly TeenPairAvoidance[]): Promise<void> {
    if (!changes.length) return;
    const app = this.app.id;
    const members = [...new Set(changes.flatMap(([pairs]) => pairs.flat()))];
    if (!members.length) return;
    const before = await tx<{ id: MemberId; person_id: string }[]>`select id, person_id from network.members
      where app_id=${app} and id in ${tx(members)} and person_id is not null`;
    const people = [...new Set(before.map(row => row.person_id))].sort();
    for (const id of people) await lockPersonPhone(tx, id);
    const current = people.length ? await tx<{ id: MemberId; person_id: string; phone_hash: string; addresses: string[] }[]>`
      select m.id, m.person_id, p.phone_hash, array_agg(ph.e164 order by ph.e164) as addresses from network.members m
      join platform.people p on p.id=m.person_id and p.deleted_at is null and p.phone_hash is not null
      join platform.phone_identities ph on ph.person_id=p.id and ph.hold is null
      where m.app_id=${app} and m.id in ${tx(members)} and m.account_status not in ('invited', 'removed')
        and m.person_id in ${tx(people)} group by m.id, m.person_id, p.phone_hash` : [];
    const prior = new Map(before.map(row => [row.id, row.person_id]));
    const accounts = this.host.accounts;
    const byMember = new Map<MemberId, { hash: string; address: string }>();
    if (accounts) for (const row of current) {
      if (row.person_id !== prior.get(row.id)) continue;
      const addresses = row.addresses.filter(address => accounts.phoneHash(address) === row.phone_hash);
      if (addresses.length === 1 && addresses[0]) byMember.set(row.id, { hash: row.phone_hash, address: addresses[0] });
    }
    const at = new Date(this.clock.now());
    for (const [pairs, approval] of changes) for (const [a, b] of pairs) {
      const first = byMember.get(a), second = byMember.get(b);
      if (!first || !second || first.hash === second.hash) {
        if (approval) throw new TeenPairApprovalConflict(approval);
        continue;
      }
      if (approval && (this.addressOf(a) !== first.address || this.addressOf(b) !== second.address)) {
        throw new TeenPairApprovalConflict(approval);
      }
      const [low, high] = first.hash < second.hash ? [first.hash, second.hash] : [second.hash, first.hash];
      const [inserted] = await tx`insert into platform.teen_pair_avoid (phone_hash_a, phone_hash_b, at, origin_opportunity_id)
        values (${low}, ${high}, ${at}, ${approval?.opportunityId ?? null})
        on conflict (phone_hash_a, phone_hash_b) do nothing returning 1`;
      if (inserted || !approval) continue;
      const [claim] = await tx<{ origin_opportunity_id: string | null }[]>`select origin_opportunity_id from platform.teen_pair_avoid
        where phone_hash_a=${low} and phone_hash_b=${high}`;
      if (claim?.origin_opportunity_id !== approval.opportunityId) throw new TeenPairApprovalConflict(approval);
    }
  }

  private async checkBookingConsent(tx: SQL, consent: BookingConsent): Promise<void> {
    const accounts = this.host.accountsFor?.(tx);
    const turn = this.host.inboundTurn?.();
    if (!accounts || !turn || consent.confirmed?.length !== consent.members.length
      || !consent.members.every(member => consent.confirmed?.includes(member.memberId))
      || !consent.members.some(member => member.memberId === turn.memberId && normalizeAddress(member.e164) === normalizeAddress(turn.from))) {
      throw new Error("Booking consent changed before commit");
    }
    await lockPersonPhones(tx, consent.members.map(member => member.personId));
    for (const { memberId, personId, e164 } of consent.members) {
      const [current] = await tx`select m.id from network.members m
        join platform.people p on p.id=m.person_id
        where m.app_id=${this.app.id} and m.id=${memberId} and m.person_id=${personId}::uuid
          and m.account_status='active' and not m.opted_out
          and (p.phone_hash=${accounts.phoneHash(e164)} or (p.phone_hash is null and not exists (
            select 1 from platform.phone_identities ph where ph.person_id=p.id and ph.e164<>${e164})))`;
      const binding = current && await accounts.activeMembership(this.app, { e164, personId });
      if (!binding || binding.membership.memberId !== memberId || !canBeMatched(await accounts.lowestAge(e164, binding.person))) {
        throw new Error("Booking consent changed before commit");
      }
    }
  }

  private async writeReliability(tx: SQL, changes: Unit["reliability"]) {
    const accounts = this.host.accountsFor?.(tx);
    if (!accounts) return;
    const memberIds = [...new Set(changes.map(change => change.memberId))];
    const personIds = [...new Set(changes.map(change => change.personId))].sort();
    for (const personId of personIds) {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`person-reliability:${personId}`}, 0))`;
    }
    const people = await tx<{ member_id: string; person_id: string; phone_hash: string }[]>`
      select m.id as member_id, p.id::text as person_id, p.phone_hash
      from network.members m
      join platform.people p on p.id = m.person_id
      join platform.memberships ms on ms.person_id = p.id and ms.app_id = m.app_id and ms.member_id = m.id
      where m.app_id = ${this.app.id} and m.id = any(${tx.array(memberIds, "TEXT")}) and m.account_status not in ('invited', 'removed')
        and p.deleted_at is null and p.phone_hash is not null and ms.state = 'active'
        and exists (select 1 from platform.phone_identities ph where ph.person_id = p.id and ph.hold is null)`;
    const byMember = new Map(people.map(person => [person.member_id, person]));
    const projection = new Map<MemberId, boolean>();
    for (const change of changes) {
      const owner = byMember.get(change.memberId);
      if (owner?.person_id !== change.personId) {
        if (!change.legacy) projection.set(change.memberId, false);
        continue;
      }
      const saved = await accounts.getMemberReliability(change.personId);
      const current: ReliabilityEvidence = { ...saved, noShows: 0, completedSinceLastNoShow: saved?.cleanStreak ?? 0 };
      const legacy = projection.has(change.memberId) ? undefined : change.legacy;
      const before = legacy && (!saved || reliabilityEvidenceMoreRestrictive(legacy, current))
        ? { ...current, ...legacy, strikes: legacy.strikes } : current;
      const next = recordReliabilityChange(before, change.kind);
      if (!saved && next.strikes === 0) continue;
      await accounts.upsertMemberReliability({ ...next, personId: change.personId, phoneHash: owner.phone_hash,
        strikes: next.strikes ?? 0, cleanStreak: next.completedSinceLastNoShow });
      if (legacy) projection.set(change.memberId, true);
    }
    if (projection.size) {
      await tx`update network.network_state s set state = jsonb_set(s.state, '{members}', (
        select coalesce(jsonb_agg(
          case when p.projected is null then member.value
            else jsonb_set(member.value, '{reliabilityProjected}', p.projected) end
          order by member.ordinality), '[]'::jsonb)
        from jsonb_array_elements(s.state->'members') with ordinality as member(value, ordinality)
        left join jsonb_each(${Object.fromEntries(projection)}::jsonb)
          as p(member_id, projected) on p.member_id = member.value->>'id'
      )) where s.id = ${this.pg.id}`;
    }
  }

  private applyCapital({ rows, cursor, rebuild }: CapitalChanges) {
    if (rebuild) this.contributions.discard();
    if (rows.length || cursor.version !== this.capitalCursor.version) this.capital.replay(rows, rebuild);
    this.capitalCursor = cursor;
  }

  private async stageCapital(tx: SQL, u: Unit) {
    const app = this.app.id;
    await tx`select pg_advisory_xact_lock(hashtext('network.capital_events'), hashtext(${app}))`;
    this.applyCapital(await readCapitalChanges(tx, this.app.id, this.capitalCursor));
    u.capital = this.capital.prepare(u.capital);
    const rows = u.capital.map(event => ({
      app_id: app, id: event.id, type: event.type, member_id: "member" in event ? event.member : null,
      t: new Date(event.t), event,
    }));
    const inserted = new Set<string>();
    for (let i = 0; i < rows.length; i += 500) {
      const saved = await tx<{ id: string }[]>`insert into network.capital_events ${tx(rows.slice(i, i + 500))}
        on conflict (app_id, id) do nothing returning id`;
      for (const row of saved) inserted.add(row.id);
    }
    u.capital = u.capital.filter(event => inserted.has(event.id));
    for (const id of u.forget) {
      await tx`with removed as (
        delete from network.capital_events where app_id = ${app}
          and (member_id = ${id} or position(${JSON.stringify(id)} in event::text) > 0)
        returning *
      ) insert into network.capital_events (app_id, id, type, member_id, t, event, seq) overriding system value
        select app_id, id, type, member_id, t, event - 'vouchedBy', seq from removed
        where type='member_joined' and member_id <> ${id} and event->>'vouchedBy' = ${id}`;
    }
    if (u.forget.size) {
      await tx`insert into network.capital_erasure_versions (app_id, version) values (${app}, 1)
        on conflict (app_id) do update set version = network.capital_erasure_versions.version + 1`;
    }
    u.capitalChanges = await readCapitalChanges(tx, this.app.id, this.capitalCursor);
  }

  /** Everything the unit produced, inside the save transaction (app.app_id is set). Rows that name a member not in this app's network.members are skipped. */
  private async writeUnit(tx: SQL, u: Unit, state?: NetworkState) {
    const app = this.app.id;
    await this.writeTeenPairAvoidance(tx, u.teenPairs);
    await u.memberCommand?.(tx);
    if (u.ages.length) {
      const store = new PgPeopleStore(tx);
      const accounts = this.host.accounts;
      u.recordedAges = [];
      for (const observation of u.ages) {
        const e164 = this.addressOf(observation.memberId);
        if (!accounts || !e164) continue;
        const recorded = await store.recordMemberAge(app, observation.memberId, e164,
          accounts.phoneHash(e164), observation.age, this.clock.now());
        if (recorded) u.recordedAges.push({ ...recorded, memberId: observation.memberId });
        const birthAccounts = this.host.accountsFor?.(tx);
        if (recorded?.personId && observation.birthDate !== undefined && birthAccounts) {
          await birthAccounts.recordBirthDate(e164, await birthAccounts.personFor(e164), observation.birthDate);
        }
      }
    }
    const barAccounts = this.host.accountsFor?.(tx);
    for (const bar of u.teenBars) {
      const e164 = this.addressOf(bar.memberId);
      if (barAccounts && e164) await barAccounts.barTeenPool(e164, bar.reason, bar.at);
    }
    const hashOf = (id: MemberId) => { const e164 = this.addressOf(id); return e164 && this.host.accounts ? this.host.accounts.phoneHash(e164) : undefined; };
    const accounts = this.host.accounts;
    if (teenFriendApp(app) && accounts) {
      const held = this.net.teenPoolHolds().map(hashOf).filter((h): h is string => !!h);
      const own = [...this.memberToAddr.values()].map(e164 => accounts.phoneHash(e164));
      if (held.length) {
        await tx`insert into platform.teen_pool_holds (phone_hash, app_id, at)
          select h, ${app}, ${new Date(this.clock.now())}::timestamptz from unnest(${tx.array(held, "TEXT")}) as h
          on conflict (phone_hash, app_id) do nothing`;
      }
      await tx`delete from platform.teen_pool_holds where app_id=${app} and phone_hash = any(${tx.array(own, "TEXT")})
        and not (phone_hash = any(${tx.array(held, "TEXT")}))`;
    }
    for (const signal of u.minorSignals) {
      await tx`insert into platform.person_minor_signals (person_id, at)
        select m.person_id, ${new Date(signal.at)}::timestamptz from network.members m
        where m.app_id = ${app} and m.id = ${signal.memberId} and m.person_id is not null
        on conflict (person_id) do update set at = greatest(platform.person_minor_signals.at, excluded.at)`;
    }
    await u.saveProfile?.(tx);
    const personIds = new Map<string, string>();
    if (u.forget.size) {
      const rows = await tx`select person.id,member.id as member_id from platform.people person
        join network.members member on member.person_id=person.id where member.app_id=${app} and member.id in ${tx([...u.forget])}
        order by person.id for update of person`;
      for (const row of rows as Row[]) personIds.set(row.member_id as string, row.id as string);
    }
    const named = new Set<string>([...u.sends.map(s => s.memberId), ...(u.inbound ? [u.inbound.member_id as string] : []),
      ...u.standingIntents.map(change => change.memberId), ...u.blocks.flat(), ...u.optOut.keys(),
      ...u.postings.map(p => p.managerId), ...u.gigPostings.map(g => g.ownerId), ...u.structuredTags.map(b => b.memberId),
      ...u.venueVisits.map(v => v.memberId), ...u.venueRejections.map(r => r.memberId), ...u.meetupArrivals.map(a => a.memberId)]);
    if (this.host.onLifecycleMilestone) {
      for (const event of u.capital) if ("member" in event) named.add(event.member);
    }
    const known = new Set<string>();
    if (named.size) for (const r of await tx`select id from network.members where app_id = ${app} and id in ${tx([...named])}`) known.add(r.id);
    const ok = (id: string) => known.has(id) && !u.forget.has(id);
    for (const change of u.standingIntents) {
      if (!ok(change.memberId)) throw new Error("Standing intent owner is unavailable");
      const rows = await tx`update network.intents set status = ${change.status}
        where app_id = ${app} and id = ${change.id} and member_id = ${change.memberId}
          and status = ${change.previousStatus} and coalesce(details, '') not like ${`${JOB_INTENT}%`}
        returning id`;
      if (rows.length !== 1) throw new Error("Selected standing intent changed before commit");
    }
    if (u.legacyIntentState) {
      const inactive = new Set(u.forget);
      for (const [member, optedOut] of u.optOut) if (optedOut) inactive.add(member);
      await reconcileLegacyIntentRows(tx, app, this.cities, u.legacyIntentState, this.clock.now(), inactive);
    }
    if (u.inbound && ok(u.inbound.member_id as string)) {
      const privateRequest = u.atomicReply && privateAtomicRequests[u.atomicReply];
      const privateFields = u.privateHomeHelpTurn ? { body: "Private home-help request.", type: "bounded_home_help" }
        : u.privateInviteTurn ? { body: "Private invitation request.", type: "member_invitation_vouch" }
          : privateRequest ? { body: privateRequest, type: u.atomicReply } : {};
      const inserted = await tx`insert into network.messages ${tx({ ...u.inbound, ...privateFields, app_id: app })}
        on conflict (id) do nothing returning id`;
      const closure = u.venueClosureReport;
      if (closure && inserted.length === 1 && closure.memberId === u.inbound.member_id) {
        await applyVenueFeedbackPg(tx, app, closure.venueId, [], closure, closure.at);
      }
    }
    const turn = this.host.inboundTurn?.();
    const queue = u.collected.size ? collectedReplyGuard(this.adapter) : undefined;
    for (const send of u.sends) {
      if (!send.invitationJoins?.length) continue;
      if (!ok(send.memberId) || send.invitationJoins.some(member => u.forget.has(member)) || !await this.invitationNoticeCurrent(tx, send.memberId, send.invitationJoins)) {
        u.collected.delete(send.id);
        u.sends = u.sends.filter(message => message.id !== send.id);
      }
    }
    // Collected replies (Cloud sends them) get the queue's own leak guard first: canary shapes, contacts,
    // the recipient's leak sources and the thread check. One that fails is not collected; it goes into
    // the queue like any other send, where the same guard parks it for staff (parked_leak_review).
    if (queue) for (const s of u.sends) {
      if (!u.collected.has(s.id) || !s.to) continue;
      const bookedLinks = s.kind === "reply" && (s.type === "proposal" || (s.type === "scheduling" && bookedUpdateKey(s.id)))
        ? this.net.approvedBookingLinks(s.oppId, s.memberId, s.body, s.id) : [];
      const staged = u.memberInvitation;
      const reviewToken = s.type === "member_invitation_review" && staged?.status === "review" && staged.review.inviterMemberId === s.memberId
        ? inviteReviewContactToken(s.body, staged.review.id) : undefined;
      const approvedContacts = [...bookedLinks, ...(reviewToken ? [reviewToken] : [])];
      const contactAllow = u.collectedPublicLinks?.get(s.id) ?? (approvedContacts.length ? approvedContacts : undefined);
      const reasons = await queue.collectedLeaks(tx, { id: s.id, ...(u.forget.has(s.memberId) ? {} : { memberId: s.memberId }), to: s.to, kind: s.kind, text: s.body, contactAllow });
      if (!collectedReplyMayLeave(reasons.length)) {
        u.collected.delete(s.id);
        if (s.type === "solo_events" || s.type === "contribution_history" || s.type === "participation_controls"
          || privateMemberMessage(s.type) || (u.atomicReply && s.type === u.atomicReply)) {
          // This result was authorized for the signed reply only.
          u.sends = u.sends.filter(message => message.id !== s.id);
          this.host.log(`[alert] a ${s.type} reply failed the collected leak guard (${this.id}, ${s.id})`);
        } else this.host.log(`[alert] a collected reply failed the leak guard and goes to the queue for review (${this.id}, ${s.id})`);
      }
    }
    const captured = u.sends.filter(s => u.collected.has(s.id) && (ok(s.memberId) || u.forget.has(s.memberId)));
    const staged = u.memberInvitation;
    const replyReason = staged ? (staged.status === "issued" ? "member_invitation" : "member_invitation_review") : u.atomicReply;
    const [reply] = captured;
    if (replyReason && !atomicMemberReplyMatches(replyReason, reply?.type ?? "", captured.length, reply?.kind === "reply")) {
      throw new Error(`Atomic ${replyReason} reply was not collected`);
    }
    if (staged) {
      const inviterId = staged.status === "issued" ? staged.referral.inviterMemberId : staged.review.inviterMemberId;
      // The invitation outcome and its allowance must roll back together if the exact reply was withheld.
      if (reply?.memberId !== inviterId || !ok(inviterId) || !this.host.saveMemberInvitation) throw new Error("Member invitation reply was not collected");
      await this.host.saveMemberInvitation(tx, this, staged);
    }
    if (captured.length) {
      if (!turn || !this.host.collectReplies) throw new Error("Signed turn collector is unavailable");
      await this.host.collectReplies(tx, captured.map(s => ({id:s.id, body:s.body, kind:s.kind === "compliance" ? "compliance" : "reply"})), replyReason);
    }
    const out = u.sends.filter(s => ok(s.memberId)).map(s => ({
      id: s.id, app_id: app, member_id: s.memberId, direction: "outbound", channel: "imessage",
      body: s.type === "bounded_home_help" ? "Private home-help reply." : s.type === "profile_fact_edit" ? "Private profile fact reply."
        : s.type === "calendar_invite" ? "Private calendar invite reply."
        : s.type === "inbox_updates" ? "Private inbox updates reply."
        : s.type === "peon_candidate_search" ? "Private job search reply."
        : gatheringMessage(s.type) ? `${gatheringPrivateBody[s.type]} reply.`
        : privateMemberMessage(s.type) ? "Private invitation reply." : s.body,
      status: u.collected.has(s.id) ? "collected" : this.adapter.storedStatus,
      inbound_id: u.collected.has(s.id) ? turn!.id : null,
      invite_join_members: s.invitationJoins ? tx.array([...s.invitationJoins], "TEXT") : null,
      booking_roster_member_ids: s.bookingRoster ? tx.array([...s.bookingRoster], "TEXT") : null,
      type: s.type ?? null, opportunity_id: s.oppId ?? null, proactive: s.proactive, system: s.system, ts: new Date(s.ts),
    }));
    // Collected replies to members join the line's thread history (platform.outbound "collected"; sent_at when Cloud accepts), so the
    // leak guard's thread check (core-14) sees what Cloud delivered, and a value split across a reply and a later text is caught.
    if (queue) await queue.recordCollected(tx, captured.filter(s => ok(s.memberId) && s.to && !privateMemberMessage(s.type))
      .map(s => ({ id: s.id, memberId: s.memberId, to: s.to!, kind: s.kind, text: s.body })));
    for (let i = 0; i < out.length; i += 500) {
      const chunk = out.slice(i, i + 500);
      const wrote = new Set((await tx`insert into network.messages ${tx(chunk)} on conflict (id) do nothing returning id`).map((r: any) => r.id as string));
      // An id that is already stored with another text is an error: the unit fails and nothing is sent under the old key (network-service-9).
      const again = chunk.filter(m => !wrote.has(m.id));
      if (again.length) {
        const stored = new Map((await tx`select id, member_id, body from network.messages where app_id = ${app} and id in ${tx(again.map(m => m.id))}`).map((r: any) => [r.id, r]));
        const clash = again.find(m => { const s = stored.get(m.id) as any; return !s || s.body !== m.body || s.member_id !== m.member_id; });
        if (clash) throw new Error(`outbound message id ${clash.id} is already stored with other content (${this.id})`);
      }
    }
    const events = u.events.filter(e => !membersOf(e).some(id => u.forget.has(id))).map(e => ({ ...e, app_id: app, at: new Date(e.at) }));
    for (let i = 0; i < events.length; i += 500) await tx`insert into network.events ${tx(events.slice(i, i + 500))}`;
    if (this.host.onLifecycleMilestone && u.capital.length && state) u.publishMilestones = () => {
      const { ledger } = this.capital;
      const attendance = new Map<MemberId, Map<string, number>>();
      for (const ev of u.capital) {
        if (ev.type !== "member_activated" && ev.type !== "plan_attended") continue;
        if (!ok(ev.member) || !ledger.isEligible(ev.member)) continue;
        const m = state.members.find(member => member.id === ev.member);
        if (!m || this.net.ageInDoubt(ev.member) || !canBeMatched(m.age)) continue;
        if (ev.type === "member_activated") {
          if (m.activated) this.pendingLifecycleMilestones.push({
            kind: "onboarding_completed",
            memberId: ev.member,
            city: this.city,
            at: ev.t,
            dedupeKey: `t3:onboarding:${app}:${ev.member}`,
          });
          continue;
        }
        let order = attendance.get(ev.member);
        if (!order) {
          order = new Map();
          for (const entry of ledger.internalEntries(ev.member)) {
            if (entry.category !== "attendance" || !entry.provenance.planId) continue;
            const opp = this.net.opps.get(entry.provenance.planId);
            if (!opp || !capitalMeetingCounts(reviewApproved(opp.review), !opp.workIntro && !opp.seat,
              opp.finalized === true && opp.settledAttendance?.[ev.member] === "Attended", ledger.isReversed(entry.id))) continue;
            order.set(entry.provenance.eventId, order.size + 1);
          }
          attendance.set(ev.member, order);
        }
        const position = order.get(ev.id);
        if (position === undefined) continue;
        const kind = position === 1 ? "irl_meeting_confirmed" : "second_meetup_retained";
        this.pendingLifecycleMilestones.push({
          kind,
          memberId: ev.member,
          city: this.city,
          at: ev.t,
          dedupeKey: `t3:${kind}:${app}:${ev.member}:${ev.planId}`,
        });
      }
    };
    const blocks = u.blocks.filter(([from, to]) => ok(from) && ok(to));
    if (blocks.length) {
      // Queue claims lock the same canonical people before reading pair safety.
      await tx`select person.id from platform.people person join network.members member on member.person_id=person.id
        where member.app_id=${app} and member.id in ${tx([...new Set(blocks.flat())])} order by person.id for key share of person`;
    }
    for (const [from, to] of blocks) {
      await tx`insert into network.edges (app_id, from_id, to_id, type, strength, explicit) values (${app}, ${from}, ${to}, 'blocked', 1, true) on conflict (from_id, to_id, type) do nothing`;
      // Blocks are person to person: the block holds on every app the two people use (the snapshot of each app reads it).
      await tx`insert into platform.person_blocks (from_person, to_person, origin_app, at)
        select f.person_id, t.person_id, ${app}, ${new Date(this.clock.now())} from network.members f, network.members t
        where f.app_id = ${app} and f.id = ${from} and t.app_id = ${app} and t.id = ${to} and f.person_id is not null and t.person_id is not null
        on conflict do nothing`;
    }
    for (const r of u.runs) await tx`insert into network.matching_runs ${tx(r)} on conflict (id) do nothing`;
    // Job and gig postings: the intent and its tagged facets on the owner (postings.ts); never for a member this unit forgets.
    for (const p of u.postings) if (ok(p.managerId)) await savePosting(tx, app, p);
    for (const g of u.gigPostings) if (ok(g.ownerId)) await saveGigPosting(tx, app, g);
    if (u.structuredTags.length) {
      const nowDate = new Date(this.clock.now());
      for (const batch of u.structuredTags) {
        if (!ok(batch.memberId)) continue;
        const reserve = await memberTagSlots(tx, app, batch.memberId);
        for (const t of batch.tags) {
          if (!reserve(t.tagId, t.polarity)) continue;
          await tx`insert into network.entity_tags
              (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
            values (${app}, ${batch.memberId}, 'member', ${batch.memberId}, ${t.tagId}, ${t.facet}, ${t.polarity}, ${t.filterMode}, ${t.privacyScope}, ${t.provenance}, ${t.confidencePm}, ${t.confirmedByMember}, ${nowDate}, ${nowDate})
            on conflict (app_id, entity_type, entity_id, tag_id, polarity) do update set
              filter_mode = excluded.filter_mode,
              privacy_scope = excluded.privacy_scope,
              provenance = excluded.provenance,
              confidence_pm = greatest(network.entity_tags.confidence_pm, excluded.confidence_pm),
              confirmed_by_member = network.entity_tags.confirmed_by_member or excluded.confirmed_by_member,
              updated_at = excluded.updated_at
            where not network.entity_tags.confirmed_by_member or excluded.confirmed_by_member`;
        }
      }
    }
    if (u.venueVisits.length || u.venueRejections.length) {
      const candidateVenueIds = [...new Set([
        ...u.venueVisits.map(v => v.venueId),
        ...u.venueRejections.map(r => r.venueId),
      ])];
      const existingVenueRows = await tx<{ id: string }[]>`
        select id from platform.venues where id = any(${tx.array(candidateVenueIds, "TEXT")})
      `;
      const existingVenueIds = new Set(existingVenueRows.map(r => r.id));
      for (const visit of u.venueVisits) {
        if (ok(visit.memberId) && existingVenueIds.has(visit.venueId)) {
          await recordVenueVisit(tx, app, visit.venueId, visit.memberId, visit.opportunityId, visit.visitedAt, {
            ...(visit.sentiment ? { sentiment: visit.sentiment } : {}),
            ...(visit.issues ? { issues: visit.issues } : {}),
            ...(visit.closedReport !== undefined ? { closedReport: visit.closedReport } : {}),
          });
        }
      }
      for (const rej of u.venueRejections) {
        if (ok(rej.memberId) && existingVenueIds.has(rej.venueId)) {
          await recordVenueRejection(tx, app, rej.venueId, rej.memberId, rej.reason, rej.rejectedAt);
        }
      }
    }
    for (const hold of u.venueHolds) {
      const res = await reserveVenueConcurrentHold(tx, {
        venueId: hold.venueId,
        appId: app,
        opportunityId: hold.opportunityId,
        headcount: hold.headcount,
        windowStart: hold.windowStart,
        windowEnd: hold.windowEnd,
      });
      if (!res.ok) {
        this.host.log(`[meetup] venue hold rejected (${this.id} ${hold.opportunityId} ${hold.venueId}): ${res.reason ?? "unavailable"}`);
      }
    }
    if (state?.opps.length) {
      const oppIds = state.opps.map(o => o.id);
      const existingHolds = await tx<{ opportunity_id: string; venue_id: string; window_start: Date; headcount: number }[]>`
        select opportunity_id, venue_id, window_start, headcount
        from platform.venue_concurrent_holds
        where app_id = ${app} and status = 'active' and opportunity_id = any(${tx.array(oppIds, "TEXT")})
      `;
      const activeHoldByOpp = new Map(existingHolds.map(h => [h.opportunity_id, h]));
      for (const opp of state.opps) {
        const confirmed = opp.status.filter(([memberId, status]) => status === "yes" && !u.forget.has(memberId)).length;
        const minQuorum = opp.plan ? Math.max(2, opp.plan.quorum ?? opp.plan.size.min ?? 2) : 2;
        const activeBooking = opp.stage === "scheduled" && opp.meetingAt !== undefined && confirmed >= minQuorum && !opp.workIntro;
        const currentHold = activeHoldByOpp.get(opp.id);
        if (!activeBooking) {
          if (currentHold) await releaseVenueConcurrentHold(tx, opp.id);
        } else if (opp.venueId) {
          const changed = !currentHold
            || currentHold.venue_id !== opp.venueId
            || currentHold.window_start.getTime() !== opp.meetingAt!
            || Number(currentHold.headcount) !== confirmed;
          if (changed) {
            if (currentHold && (currentHold.venue_id !== opp.venueId || currentHold.window_start.getTime() !== opp.meetingAt!)) {
              await releaseVenueConcurrentHold(tx, opp.id);
            }
            const holdRes = await reserveVenueConcurrentHold(tx, {
              venueId: opp.venueId,
              appId: app,
              opportunityId: opp.id,
              headcount: confirmed,
              windowStart: opp.meetingAt!,
              windowEnd: opp.meetingAt! + 2 * HOUR,
            });
            if (!holdRes.ok) {
              this.host.log(`[meetup] booking hold rejected (${this.id} ${opp.id} ${opp.venueId}): ${holdRes.reason ?? "unavailable"}`);
              if (opp.backupVenueId && opp.backupVenueId !== opp.venueId) {
                const backupRes = await reserveVenueConcurrentHold(tx, {
                  venueId: opp.backupVenueId,
                  appId: app,
                  opportunityId: opp.id,
                  headcount: confirmed,
                  windowStart: opp.meetingAt!,
                  windowEnd: opp.meetingAt! + 2 * HOUR,
                });
                if (!backupRes.ok) {
                  this.host.log(`[meetup] backup booking hold rejected (${this.id} ${opp.id} ${opp.backupVenueId}): ${backupRes.reason ?? "unavailable"}`);
                } else {
                  u.pendingVenueHoldPivots.push({
                    oppId: opp.id,
                    failedVenueId: opp.venueId,
                    backupVenueId: opp.backupVenueId,
                  });
                }
              }
            }
          }
        }
        if (opp.workIntro && opp.workIntro.channel !== "NoChannel" && !opp.participants.some(pid => u.forget.has(pid))) {
          const ready = workIntroReady(opp);
          const notices = Object.values(opp.bookedAt ?? {});
          await upsertWorkIntro(tx, app, {
            opportunityId: opp.id,
            channel: opp.workIntro.channel,
            introSentAt: ready ? opp.workIntro.emailSentAt ?? (notices.length ? Math.min(...notices) : null) : null,
            slotConfirmedAt: opp.workIntro.videoSlotAt ?? null,
            meetUrl: opp.workIntroPendingUpdate ? null : opp.workIntro.videoUrl ?? null,
            followupDueAt: opp.workIntro.followupDueAt ?? opp.followupAt ?? null,
            followupSentAt: opp.feedbackSent ? (opp.workIntro.completedAt ?? this.clock.now()) : null,
            stage: opp.stage === "done" ? "completed" : opp.stage === "closed" ? "closed" : ready ? "introduced" : "pending",
            updatedAt: this.clock.now(),
          });
        }
      }
    }
    if (u.meetupArrivals.length) {
      const backupIds = [...new Set(u.meetupArrivals.map(a => a.backupVenueId).filter((v): v is string => !!v))];
      let existingBackupIds = new Set<string>();
      if (backupIds.length) {
        const rows = await tx<{ id: string }[]>`
          select id from platform.venues where id = any(${tx.array(backupIds, "TEXT")})
        `;
        existingBackupIds = new Set(rows.map(r => r.id));
      }
      for (const arrival of u.meetupArrivals) {
        if (!ok(arrival.memberId)) continue;
        const backupVenueId = arrival.backupVenueId && existingBackupIds.has(arrival.backupVenueId)
          ? arrival.backupVenueId
          : null;
        await upsertMeetupArrival(tx, app, { ...arrival, backupVenueId });
      }
    }
    for (const [id, out] of u.optOut) if (ok(id)) {
      await tx`update network.members set opted_out = ${out} where app_id = ${app} and id = ${id}`;
      if (out) await this.host.homeHelpRecipientStopped?.(tx, app, id);
    }
    // The forget path (an under-age decline, leaving the app, deleting everything): keep only the id. Nothing that names the member stays.
    for (const id of u.forget) {
      // Seal old signed replay payloads in the same canonical removal transaction. Keep only dedupe metadata.
      const address = this.addressOf(id);
      const senderHash = address && this.host.accounts?.phoneHash(address);
      await tx`update platform.inbound set status='unresolved',response=null,replies='[]'::jsonb,receipt=null,receipt_hash=null,action_receipts='{}'::jsonb,
        sender=null,event=null,sender_hash=null,member_id=null,app_id=null
        where request_hash is not null and app_id=${app} and (member_id=${id} or sender_hash=${senderHash ?? null})
        and id<>${turn?.id ?? ""}`;
      await tx`delete from platform.teen_pool_holds where app_id = ${app}
        and (phone_hash = ${senderHash ?? null} or phone_hash in (select phone_hash from platform.people where id = ${personIds.get(id) ?? null}))`;
      await tx`delete from platform.calendar_invites where app_id = ${app}
        and (member_id = ${id} or (${senderHash ?? null}::text is not null and phone_hash = ${senderHash ?? null}))`;
      const cancelledEvents = await tx<{ id: string }[]>`
        update platform.external_events
        set anchor_member_id = null,
            confirmed_network_anchors = greatest(0, confirmed_network_anchors - 1),
            confirmed_network_total = greatest(0, confirmed_network_total - 1),
            status = case
              when status in ('published', 'active') and greatest(0, confirmed_network_anchors - 1) = 0 then 'cancelled_no_anchor'
              else status
            end,
            updated_at = ${new Date(this.clock.now())}
        where app_id = ${app} and anchor_member_id = ${id}
        returning id
      `;
      for (const ev of cancelledEvents) {
        await releaseVenueConcurrentHold(tx, `ext_event:${ev.id}`);
      }
      if (app === "slop" || app === "friends" || app === "ntwrk") {
        await tx`select set_config('app.app_id', 'slop', true), set_config('app.current_app', 'slop', true)`;
        try {
          await tx`delete from platform.external_sourcing_tickets where app_id = ${app} and member_id = ${id}`;
          await tx`update platform.external_prospects set converted_member_id = null, updated_at = ${new Date(this.clock.now())}
            where converted_member_id = ${id}`;
        } finally {
          await tx`select set_config('app.app_id', ${app}, true), set_config('app.current_app', ${app}, true)`;
        }
      }
      const forgottenWorkOppIds = (state?.opps ?? [])
        .filter(opp => opp.workIntro && (opp.workIntro.candidateId === id || opp.workIntro.managerId === id || opp.participants.includes(id)))
        .map(opp => opp.id);
      await tx`
        delete from network.work_intros
        where app_id = ${app}
          and (
            opportunity_id in (select opportunity_id from network.participations where app_id = ${app} and member_id = ${id})
            or (${forgottenWorkOppIds.length > 0} and opportunity_id = any(${tx.array(forgottenWorkOppIds, "TEXT")}))
          )
      `;
      await tx`delete from network.messages where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.feedback where app_id = ${app} and (from_id = ${id} or about_id = ${id})`;
      // Every event that names them, by the same keys the writer reads (membersOf): actor, object and the payload.
      await tx`delete from network.events where app_id = ${app} and (actor_id = ${id} or object_id = ${id}
        or payload->>'memberId' = ${id} or payload->>'from' = ${id} or payload->>'newMemberId' = ${id} or payload->>'out' = ${id} or payload->>'in' = ${id}
        or payload->>'target' = ${id} or payload->>'by' = ${id}
        or coalesce(payload->'participants', '[]'::jsonb) @> to_jsonb(${id}::text) or coalesce(payload->'members', '[]'::jsonb) @> to_jsonb(${id}::text)
        or jsonb_exists(coalesce(payload->'attendance', '{}'::jsonb), ${id}))`;
      await tx`delete from network.review_judgments where app_id = ${app} and ${id} = any(member_ids)`;
      await tx`update network.matching_runs set summary = jsonb_set(summary, '{top}', coalesce((select jsonb_agg(t order by n) from jsonb_array_elements(summary->'top') with ordinality as x(t, n)
          where not coalesce(t->'participants', '[]'::jsonb) @> to_jsonb(${id}::text)), '[]'::jsonb))
        where app_id = ${app} and jsonb_typeof(summary->'top') = 'array' and position(${`"${id}"`} in (summary->'top')::text) > 0`;
      await tx`update network.matching_runs set summary = jsonb_set(summary, '{searchOutcomes}',
          coalesce((select jsonb_agg(entry order by n) from jsonb_array_elements(summary->'searchOutcomes') with ordinality as x(entry, n)
            where entry->>'memberId' is distinct from ${id}), '[]'::jsonb))
        where app_id = ${app} and summary->'searchOutcomes' @> ${[{ memberId: id }]}::jsonb`;
      await tx`with removed as (
          delete from network.facets where app_id = ${app} and member_id = ${id}
          returning source, status, tags
        )
        insert into platform.age_check_carryovers (person_id, app_id)
        select p.id, ${app} from platform.people p
        where p.id = ${personIds.get(id) ?? null}::uuid and p.deleted_at is null
          and (p.lowest_age is null or p.lowest_age >= ${minMemberAge})
          and exists (select 1 from removed where source='staff' and status='confirmed' and 'verify:age:fail'=any(tags))
        on conflict do nothing`;
      await tx`delete from network.entity_tags where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.peon_gig_drafts where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.peon_gig_outcomes where app_id = ${app} and (poster_id = ${id} or worker_id = ${id}) and scam_flagged = false`;
      await tx`delete from network.exchange_items where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.external_rec_feedback where app_id = ${app} and member_id = ${id}`;
      await tx`delete from platform.profile_suggestion_batches where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.intents where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.presence where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.venue_visits where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.venue_rejections where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.meetup_arrivals where app_id = ${app} and member_id = ${id}`;
      await tx`delete from network.edges where app_id = ${app} and (from_id = ${id} or to_id = ${id})`;
      await tx`delete from network.channel_identities where app_id = ${app} and member_id = ${id}`;
      await tx`delete from platform.member_invitations where app_id=${app} and (inviter_member_id=${id} or redeemed_member_id=${id})`;
      await tx`delete from platform.member_invitation_reviews where app_id=${app} and inviter_member_id=${id}`;
      await tx`savepoint sp_forget_seed_attr`;
      try {
        await tx`delete from platform.seed_invitation_attributions where app_id=${app} and member_id=${id}`;
        await tx`release savepoint sp_forget_seed_attr`;
      } catch (err) {
        await tx`rollback to savepoint sp_forget_seed_attr`;
        await tx`release savepoint sp_forget_seed_attr`;
        const code = (err as { code?: string })?.code;
        if (code !== "42501" && code !== "42P01") throw err;
      }
      const linkedNotices = await tx`select id,inbound_id,booking_roster_member_ids is not null as booking from network.messages where app_id=${app}
        and (${id}=any(invite_join_members) or ${id}=any(booking_roster_member_ids))`;
      if (linkedNotices.length) {
        const ids = linkedNotices.map(row => row.id as string);
        await tx`update platform.outbound set body=null, ended_at=coalesce(ended_at,${new Date(this.clock.now())}),
          status=case when status=any(${tx.array([...WAITING_STATUSES, "collected", "send_unknown"], "TEXT")}) then 'dropped_forgotten' else status end
          where app_id=${app} and id in ${tx(ids)}`;
        const turns = linkedNotices.flatMap(row => row.inbound_id ? [row.inbound_id as string] : []);
        if (turns.length) await tx`update platform.inbound set status='unresolved',response=null,replies='[]'::jsonb,
          receipt=null,receipt_hash=null,action_receipts='{}'::jsonb where app_id=${app} and id in ${tx(turns)}`;
        await tx`update network.messages set body=case when booking_roster_member_ids is not null then 'Booking notice erased.' else 'Invitation notice erased.' end,
          booking_roster_member_ids=null,invite_join_members=null where app_id=${app} and id in ${tx(ids)}`;
        const bookingDeliveries = linkedNotices.filter(row => row.booking).map(row => `net:${row.id}`);
        if (bookingDeliveries.length) await tx`update notify.inbox_items set summary='Booking notice erased.'
          where app_id=${app} and delivery_id in ${tx(bookingDeliveries)}`;
      }
      await tx`update network.members set invited_by = null where app_id = ${app} and invited_by = ${id}`;
      await tx`update network.members set name = null, home_city = null, home_area = null, account_status = 'removed', opted_out = false, age = null, invited_by = null,
        community = null, occupation = null, bio = null, participation_window=null, prefs = '{}'::jsonb, unanswered_proactive = 0, joined_at = null, person_id = null where app_id = ${app} and id = ${id}`;
      if (personIds.has(id)) await tx`select notify.forget_data(${personIds.get(id)!},${app})`;
      // The persisted queue keeps no text or address of theirs; what still waits is never sent.
      await tx`update platform.outbound set body = null, to_address = null, admission_context_hash = null, ended_at = coalesce(ended_at, ${new Date(this.clock.now())}),
        status = case when status = any(${`{${WAITING_STATUSES.join(",")}}`}::text[]) then 'dropped_forgotten' else status end
        where app_id = ${app} and member_id = ${id}`;
    }
    // The persisted queue: the unit's sends in this same transaction (delivered after the commit). The one
    // decline to a member the unit forgets goes as a text to a non-member. Sends it does not queue (the live
    // flags are off, no address) get their status here.
    if (this.adapter.enqueue) {
      const queued = u.sends.filter(s => !u.collected.has(s.id) && (ok(s.memberId) || u.forget.has(s.memberId)));
      const refused = await this.adapter.enqueue(tx, queued, u.forget);
      for (const [id, status] of refused) await tx`update network.messages set status = ${status} where app_id = ${app} and id = ${id} and direction = 'outbound'`;
    }
    if (u.capital.length || u.forget.size) await this.stageCapital(tx, u);
    // Last: the action receipt commits with the relay log, the messages and the queued rows, or none of them do.
    await u.completeAction?.(tx);
  }

  /**
   * Deliver what was committed: the platform consent ledger, the member's own opt-out and the person
   * cap first, then the adapter; store each new status. An adapter error keeps the rows waiting: the
   * next tick hands them over again (the provider key stops a second send).
   */
  async deliver() {
    const batch = this.committed.splice(0);
    // The persisted queue holds the sends already (written in the save): it delivers what is due.
    if (this.adapter.enqueue) return this.drainQueue();
    if (!batch.length) return;
    // The platform consent ledger is the source of truth for STOP at send time (not an adapter's memory).
    const stopped = (await this.host.consentRefused?.(this, batch)) ?? new Set<string>();
    // The member's own opt-out (network.members.opted_out), whatever wrote it.
    const ids = [...new Set(batch.filter(b => b.kind !== "compliance" && !stopped.has(b.id)).map(b => b.memberId))];
    if (ids.length) {
      const out = new Set((await this.scoped(tx => tx`select id from network.members where app_id = ${this.app.id} and opted_out and id in ${tx(ids)}`)).map((r: any) => r.id as string));
      for (const b of batch) if (b.kind !== "compliance" && out.has(b.memberId)) stopped.add(b.id);
    }
    const open = batch.filter(b => !stopped.has(b.id));
    const capped = await this.host.capRefused(this, open);
    const go = open.filter(b => !capped.has(b.id));
    await this.storeStatuses([...stopped].map(id => ({ id, status: "refused_opted_out" })));
    await this.storeStatuses([...capped].map(id => ({ id, status: "refused_person_cap" })));
    if (!go.length) return;
    try {
      const ds = await this.adapter.deliver(go);
      await this.storeStatuses(ds, new Set(go.map(b => b.id)));
      // A send the adapter refused did not go out: its person-cap slot goes back (dry-run counts as sent).
      const notSent = ds.filter(d => NOT_SENT.test(d.status)).map(d => d.id);
      if (notSent.length) await this.host.capRelease?.(notSent);
      if (this.host.delivered) {
        const accepted = new Map(ds.filter(d => /^(accepted|sent|delivered|read|dry_run)$/.test(d.status)).map(d => [d.id, d.status]));
        const sent = go.filter(b => accepted.has(b.id)).map(b => accepted.get(b.id) === "dry_run" ? b : { ...b, acceptedAt: this.clock.now() });
        if (sent.length) await this.host.delivered(this, sent).catch(e => this.host.log(`[deliver] delivered hook failed (${this.id}): ${(e as Error).message}`));
      }
    } catch (e) {
      this.host.log(`[deliver] ${go.length} send(s) wait for the next tick (${this.id}): ${(e as Error).message}`);
      this.retry.push(...go);
    }
  }
  /** Sends the adapter could not take (an error after commit): handed over again on the next tick. */
  private retry: Outbound[] = [];

  /**
   * The persisted queue: deliver what is due for this app (consent, the person cap and every line rule
   * are checked at send time inside the queue), store the new statuses, and give the sends that went
   * out to the host (the inbox). An error leaves the rows in the queue for the next tick.
   */
  private async drainQueue() {
    let ds: Delivery[];
    const current = () => this.scoped(tx => this.view.isCurrent(tx));
    const reload = async () => (await this.store.withTickLock(async () => {
      await this.importStored();
      this.view.imported();
      return true as const;
    })) === true;
    try {
      if (!await current() && !await reload()) {
        this.host.log(`[deliver] the queue waits for the next tick (${this.id}): the state lock is busy`);
        return;
      }
      ds = await this.adapter.deliver([]);
      if (!await current()) {
        if (await reload()) ds = [...ds, ...await this.adapter.deliver([])];
        else this.host.log(`[deliver] the rest of the queue waits for the next tick (${this.id}): the state lock is busy`);
      }
    } catch (e) { this.host.log(`[deliver] the queue waits for the next tick (${this.id}): ${(e as Error).message}`); return; }
    await this.drained(ds);
    await this.projectNotifications();
  }

  async drained(ds: Delivery[]) {
    await this.storeStatuses(ds.filter(d => d.memberId && (d.app ?? this.app.id) === this.app.id));
    await this.scoped(tx => tx`update network.messages m set status = o.status from platform.outbound o
      where m.app_id = ${this.app.id} and m.direction = 'outbound' and o.app_id = m.app_id and o.id = m.id and o.member_id = m.member_id
      and m.status = any(${tx.array([...WAITING_STATUSES, ...GATEWAY_WAITING], "TEXT")}) and o.status <> all(${tx.array([...WAITING, ...GATEWAY_WAITING], "TEXT")})`);
  }

  async stateCurrent(tx?: SQL): Promise<boolean> {
    const read = (t: SQL) => tx ? t`select xmin::text as v from network.network_state where id = ${this.pg.id} for share` : t`select xmin::text as v from network.network_state where id = ${this.pg.id}`;
    const [r] = tx ? await read(tx) : await this.scoped(read);
    return !r || r.v === this.pg.seen;
  }

  /** Repair the existing Notify projection after acceptance, including a crash after its SQL commit. */
  async projectNotifications() {
    if (!this.host.delivered) return;
    await this.store.withLock(async () => {
      const rows = await this.scoped(tx => tx`select m.id,m.member_id,m.body,m.type,m.opportunity_id,m.proactive,m.system,m.ts,o.kind,o.sent_at,o.status as outbound_status
        from network.messages m left join platform.outbound o on o.id=m.id and o.app_id=m.app_id
        left join platform.inbound inbound on inbound.id=m.inbound_id
        join network.members member on member.app_id=m.app_id and member.id=m.member_id
        where m.app_id=${this.app.id} and m.direction='outbound' and member.account_status<>'removed'
        and m.notification_recorded_at is null and (
          (o.status in ('accepted','sent','delivered','read') and o.sent_at is not null and o.body is not null and o.to_address is not null)
          or (o.id is null and m.status='sent' and inbound.status='done' and inbound.receipt->>'outcome'='accepted'))
        order by coalesce(o.sent_at,m.ts),m.id limit 50`);
      for (const r of rows as Row[]) {
        const message:Outbound={id:r.id as string,memberId:r.member_id as string,body:r.body as string,kind:(r.kind??"reply") as Outbound["kind"],
          type:r.type as string|undefined,oppId:r.opportunity_id as string|undefined,proactive:r.proactive as boolean,system:r.system as boolean,
          ts:new Date(r.ts as string).getTime(),...(r.sent_at?{acceptedAt:new Date(r.sent_at as string).getTime()}:{} )};
        try {
          await this.host.delivered!(this,[message]);
          // The select qualified the row; mark it by id alone (a message whose status lagged the queue's, e.g. a crash after
          // acceptance, would otherwise be selected and projected again on every drain), and repair that status from the queue's.
          await this.scoped(tx=>tx`update network.messages set notification_recorded_at=${new Date(this.clock.now())},
            status=coalesce(${(r.outbound_status as string | null) ?? null}::text,status)
            where id=${message.id} and app_id=${this.app.id} and notification_recorded_at is null and direction='outbound'`);
        } catch {this.host.log(`[deliver] notification projection waits (${this.id})`);}
      }
    });
  }

  async storeStatuses(ds: Delivery[], only?: Set<string>) {
    const rows = ds.filter(d => d.status !== this.adapter.storedStatus && (!only || only.has(d.id)));
    if (!rows.length) return;
    await this.scoped(async tx => {
      for (const d of rows) await tx`update network.messages m set status = coalesce((select o.status from platform.outbound o
        where o.app_id = m.app_id and o.id = m.id and o.member_id = m.member_id), ${d.status})
        where m.app_id = ${this.app.id} and m.id = ${d.id} and m.direction = 'outbound'`;
    });
  }

  private async currentCalendarOwner(tx: SQL, e164: string, memberId: MemberId, localOptIn: boolean): Promise<CalendarSchedulingOwner | undefined> {
    if (!localOptIn) return;
    const accounts = this.host.accountsFor?.(tx) ?? this.host.accounts;
    const binding = await accounts?.activeMembership(this.app, { e164, personId: null });
    if (!binding || binding.membership.memberId !== memberId) return;
    const [member] = await tx`select id,prefs,participation_state,participation_window from network.members where app_id=${this.app.id} and id=${memberId}
      and person_id=${binding.person.id} and account_status='active' and not opted_out
      and (select count(*) from platform.phone_identities phone where phone.person_id=${binding.person.id})=1`;
    const adult = canBeMatched(await accounts!.lowestAge(e164, binding.person));
    const exact = !!member && effectiveParticipation(member as Parameters<typeof effectiveParticipation>[0], this.clock.now()).state !== "paused";
    if (calendarBridgeOwnerAllowed(adult, localOptIn, exact)) return { app: this.app.id, personId: binding.person.id, memberId };
  }

  async calendarSchedulingOwner(e164: string, memberId: MemberId): Promise<CalendarSchedulingOwner | undefined> {
    const state = await this.pg.load();
    return this.scoped(tx => this.currentCalendarOwner(tx, e164, memberId, storedCalendarOwnerOptedIn(state, memberId, this.clock.now())));
  }

  private async withSchedulingCalendar<T>(target: CalendarSchedulingTarget | undefined, operation: () => Promise<T>): Promise<T> {
    const bridge = this.calendarScheduling;
    if (!bridge || !target) return operation();
    const view = new Map<MemberId, CalendarSchedulingObservation>();
    try {
      const state = await this.pg.load();
      const ids = state ? schedulingCalendarMembers(state, target, this.clock.now()).slice(0, 12) : [];
      const owners = ids.length ? await this.scoped(async tx => {
        const rows = await tx<{ member_id: string; e164: string }[]>`select m.id as member_id, ph.e164 from network.members m
          join platform.phone_identities ph on ph.person_id=m.person_id and ph.hold is null
          where m.app_id=${this.app.id} and m.id in ${tx(ids)} order by m.id,ph.e164`;
        const canonical: CalendarSchedulingOwner[] = [];
        for (const id of ids) {
          const phones = rows.filter(row => row.member_id === id);
          if (phones.length !== 1) continue;
          const owner = await this.currentCalendarOwner(tx, phones[0]!.e164, id, true);
          if (owner) canonical.push(owner);
        }
        return canonical;
      }) : [];
      await Promise.all(owners.map(async owner => {
        const current = await bridge.load(owner);
        if (current) view.set(owner.memberId, current);
      }));
    } catch (e) {
      this.host.log(`[calendar] no free/busy view for this unit (${this.id}): ${(e as Error).message}`);
      view.clear();
    }
    return this.calendarViews.run(view, operation);
  }

  private async workProviderCurrent(item: PendingWorkIntroDispatch): Promise<boolean> {
    const roster = await this.readState(n => {
      const current = item.kind === "email" ? n.workEmailDispatchCurrent(item.req) : n.workVideoDispatchCurrent(item.req);
      const intro = n.opps.get(item.req.oppId)?.workIntro;
      return current && intro?.app === this.app.id ? [intro.candidateId, intro.managerId] as const : undefined;
    });
    if (!roster) return false;
    const [candidate, manager] = roster;
    return this.scoped(async tx => {
      if (await this.canonicalPairBlocked(tx, candidate, manager)) return false;
      const parties = await this.relayParties([candidate, manager], tx);
      for (const party of parties.values()) if (!party.adult || party.held || party.optedOut) return false;
      const identities = await tx<{ id: MemberId; email: string | null }[]>`select a.member_id as id,
          (select btrim(ci.address) from network.channel_identities ci
            where ci.app_id = a.app_id and ci.member_id = a.member_id and ci.channel = 'email'
            order by ci.is_primary desc, ci.address limit 1) as email
        from platform.matching_ages a where a.app_id = ${this.app.id}
          and a.member_id in (${candidate}, ${manager}) and not a.banned`;
      return identities.length === 2 && (item.kind !== "email" || (
        identities.find(r => r.id === candidate)?.email === item.req.candidateEmail
        && identities.find(r => r.id === manager)?.email === item.req.managerEmail));
    });
  }

  async flushPendingWorkIntros(): Promise<void> {
    if (this.flushingWorkIntros) return;
    if (!this.pendingWorkIntros.length) {
      const recovered = [...this.net.opps.values()]
        .filter(o => o.stage === "scheduled" && o.workIntro && o.workIntroPending);
      for (const o of recovered) {
        const p = o.workIntroPending!;
        if (p.kind === "WarmEmail" && this.host.workEmailTransport && p.candidateEmail && p.managerEmail) {
          this.pendingWorkIntros.push({
            kind: "email",
            req: {
              oppId: o.id,
              app: this.app.id,
              candidateId: p.candidateId,
              managerId: p.managerId,
              candidateEmail: p.candidateEmail,
              managerEmail: p.managerEmail,
              subject: p.subject,
              at: this.clock.now(),
            },
          });
        } else if (p.kind === "WarmEmail") {
          continue;
        } else if (p.kind === "ScheduledVideo" && this.host.videoMeetingTransport && p.videoSlotAt !== undefined) {
          this.pendingWorkIntros.push({
            kind: "video_create",
            req: {
              oppId: o.id,
              app: this.app.id,
              candidateId: p.candidateId,
              managerId: p.managerId,
              startAt: p.videoSlotAt,
              title: p.subject,
            },
          });
        } else {
          await this.unitOfWork(n => n.completeWorkIntroDispatch(o.id, { ok: false, error: "transport_unconfigured" }))
            .catch(e => this.host.log(`[work-comms] fallback completion failed (${this.id} ${o.id}): ${(e as Error).message}`));
        }
      }
      for (const o of this.net.opps.values()) {
        if (o.stage !== "scheduled" || o.workIntro?.channel !== "ScheduledVideo") continue;
        const pendingUpdate = o.workIntroPendingUpdate;
        if (!pendingUpdate) continue;
        if (this.host.videoMeetingTransport) {
          const { oppId, meetingId, title, startAt, durationMinutes, changeRef } = pendingUpdate;
          this.pendingWorkIntros.push({ kind: "video_update", req: { oppId, meetingId, title, startAt, durationMinutes, changeRef } });
        }
      }
    }
    if (!this.pendingWorkIntros.length) return;
    this.flushingWorkIntros = true;
    try {
      while (this.pendingWorkIntros.length) {
        const item = this.pendingWorkIntros.shift()!;
        if (!await this.workProviderCurrent(item)) continue;
        if (item.kind === "email") {
          const emailText = `${item.req.subject}\n${item.req.text ?? ""}`;
          const leakReasons = this.net.guardWorkIntroOutbound([item.req.candidateId, item.req.managerId], emailText);
          if (leakReasons.length > 0) {
            this.host.log(`[alert] work_intro email blocked by leak guard (${this.id} ${item.req.oppId}): ${leakReasons.join(",")}`);
            await this.unitOfWork(n => n.completeWorkIntroDispatch(item.req.oppId, { ok: false, error: "leak_guard_blocked" }));
            continue;
          }
          const transport = this.host.workEmailTransport;
          if (!transport) continue;
          const res = await transport.send(item.req).catch(() => undefined);
          if (!res || res.uncertain) continue;
          await this.unitOfWork(n => n.workEmailDispatchCurrent(item.req) && n.completeWorkIntroDispatch(item.req.oppId, {
            ok: res.ok,
            ...("sentAt" in res && res.sentAt !== undefined ? { sentAt: res.sentAt } : {}),
            ...(res.id?.trim() ? { emailMessageId: res.id.trim() } : {}),
            ...(res.error ? { error: res.error } : {}),
          }));
        } else if (item.kind === "video_create") {
          const leakReasons = this.net.guardWorkIntroOutbound([item.req.candidateId, item.req.managerId], item.req.title);
          if (leakReasons.length > 0) {
            this.host.log(`[alert] work_intro video create blocked by leak guard (${this.id} ${item.req.oppId}): ${leakReasons.join(",")}`);
            await this.unitOfWork(n => n.completeWorkIntroDispatch(item.req.oppId, { ok: false, error: "leak_guard_blocked" }));
            continue;
          }
          const transport = this.host.videoMeetingTransport;
          const res = transport
            ? await transport.create(item.req).catch(e => ({ ok: false as const, error: e instanceof Error ? e.message : "create_failed" }))
            : { ok: false as const, error: "transport_unconfigured" };
          await this.unitOfWork(n => n.workVideoDispatchCurrent(item.req) && n.completeWorkIntroDispatch(item.req.oppId, {
            ok: res.ok,
            ...("url" in res && res.url ? { videoUrl: res.url } : {}),
            ...("id" in res && res.id ? { meetingId: res.id } : {}),
            ...(res.error ? { error: res.error } : {}),
          }));
        } else if (item.kind === "video_update") {
          const opp = this.net.opps.get(item.req.oppId);
          const participants = opp ? opp.participants : [];
          const leakReasons = this.net.guardWorkIntroOutbound(participants, item.req.title);
          if (leakReasons.length > 0) {
            this.host.log(`[alert] work_intro video update blocked by leak guard (${this.id} ${item.req.oppId}): ${leakReasons.join(",")}`);
            continue;
          }
          const transport = this.host.videoMeetingTransport;
          if (!transport) continue;
          const res = transport.update
            ? await transport.update(item.req).catch(() => undefined)
            : { ok: false, error: "update_unsupported" };
          if (!res || ("uncertain" in res && res.uncertain)) continue;
          await this.unitOfWork(n => n.completeWorkVideoUpdate(item.req, res));
        }
      }
    } finally {
      this.flushingWorkIntros = false;
    }
  }

  async flushPendingVenueHoldPivots(): Promise<void> {
    if (this.flushingVenueHoldPivots || !this.pendingVenueHoldPivots.length) return;
    this.flushingVenueHoldPivots = true;
    try {
      for (const pivot of this.pendingVenueHoldPivots.splice(0)) {
        await this.unitOfWork(n => n.pivotBookedOppToBackup(pivot.oppId, pivot.failedVenueId, pivot.backupVenueId))
          .catch(e => this.host.log(`[meetup] backup hold pivot failed (${this.id} ${pivot.oppId}): ${(e as Error).message}`));
      }
    } finally {
      this.flushingVenueHoldPivots = false;
    }
  }

  async tick(opts?: { now?: number; forceMatching?: boolean; forcePlans?: boolean }): Promise<boolean> {
    const now = opts?.now ?? this.clock.now();
    const force = opts?.forceMatching || opts?.forcePlans ? { matching: opts.forceMatching, plans: opts.forcePlans } : undefined;
    const ran = await runTick(this.net, this.store, now, unit => this.withSchedulingCalendar({ kind: "tick" }, unit), force);
    this.lastTick = { at: now, ran };
    if (this.retry.length) this.committed.unshift(...this.retry.splice(0));
    await this.deliver();
    await this.flushPendingWorkIntros().catch(e => this.host.log(`[work-comms] dispatch after tick failed (${this.id}): ${(e as Error).message}`));
    await this.flushPendingVenueHoldPivots().catch(e => this.host.log(`[meetup] backup hold pivot after tick failed (${this.id}): ${(e as Error).message}`));
    await this.flushPendingLifecycleMilestones().catch(e => this.host.log(`[attribution] lifecycle flush failed (${this.id}): ${(e as Error).message}`));
    await this.storeStatuses(await this.adapter.flush());
    if (tickRepairsProjection(ran, !!this.adapter.enqueue)) await this.projectNotifications();
    if (ran && this.capital.capital?.flags) {
      const flags = this.capital.capital.flags(this.clock.now());
      if (flags.length > 0) {
        this.host.log(`[capital] gaming flags (${this.id}): ${flags.length} (${flags.slice(0, 3).map(f => f.kind).join(",")})`);
      }
    }
    if (tickRunsFollowup(ran, !!this.host.afterTick)) await this.host.afterTick?.(this).catch(e => this.host.log(`[tick] after-tick work failed (${this.id}): ${(e as Error).message}`));
    return ran;
  }

  lastStoredTickAt(): Promise<number | undefined> {
    return this.scoped(async tx => {
      const [row] = await tx<{ at: string | null }[]>`select state->>'lastTick' as at from network.network_state where id = ${this.pg.id}`;
      const tickAt = Number(row?.at);
      return Number.isSafeInteger(tickAt) && tickAt > 0 ? tickAt : undefined;
    });
  }

  async unitOfWork<T>(fn: (n: ConsentNetwork) => Promise<T> | T, scheduling?: CalendarSchedulingTarget): Promise<T> {
    const out = await this.withSchedulingCalendar(scheduling, () => runStored(this.net, this.store, fn));
    await this.deliver().catch(e => this.host.log(`[deliver] delivery after a committed unit failed (${this.id}): ${(e as Error).message}`));
    await this.flushPendingWorkIntros().catch(e => this.host.log(`[work-comms] dispatch after unit failed (${this.id}): ${(e as Error).message}`));
    await this.flushPendingVenueHoldPivots().catch(e => this.host.log(`[meetup] backup hold pivot after unit failed (${this.id}): ${(e as Error).message}`));
    await this.flushPendingLifecycleMilestones().catch(e => this.host.log(`[attribution] lifecycle flush failed (${this.id}): ${(e as Error).message}`));
    return out;
  }

  private async flushPendingLifecycleMilestones(): Promise<void> {
    if (this.flushingLifecycleMilestones || !this.host.onLifecycleMilestone || this.pendingLifecycleMilestones.length === 0) return;
    this.flushingLifecycleMilestones = true;
    try {
      while (this.pendingLifecycleMilestones.length > 0) {
        const batch = this.pendingLifecycleMilestones.splice(0, 25);
        for (const ev of batch) {
          await this.host.onLifecycleMilestone(this, ev).catch(e =>
            this.host.log(`[attribution] lifecycle milestone webhook skipped (${this.id} ${ev.kind}): ${(e as Error).message}`),
          );
        }
      }
    } finally {
      this.flushingLifecycleMilestones = false;
    }
  }

  async reviewUnitOfWork(fn: (n: ConsentNetwork) => ActionResult, scheduling?: Extract<CalendarSchedulingTarget, { kind: "review" }>): Promise<ActionResult> {
    try {
      return await this.unitOfWork(fn, scheduling);
    } catch (error) {
      if (!(error instanceof TeenPairApprovalConflict)) throw error;
      const { opportunityId, revision } = error.approval;
      this.invalidateSnapshotCache();
      return this.unitOfWork(n => n.refuseTeenPairApproval(opportunityId, revision));
    }
  }

  private async importStored(): Promise<void> {
    const s = await this.store.load();
    if (s) this.net.importState(s);
    this.unit = newUnit();
  }

  /** The review queue, oldest first, from the newest stored state. Read-only: nothing is saved (audit network-service-19). */
  reviewQueue() {
    return this.store.withLock(async () => {
      await this.importStored();
      return this.net.reviewQueue().map(item => ({ ...item, judged: this.net.opps.get(item.oppId)?.review?.judged }));
    });
  }

  dateStanding(): Promise<DateStandingValidity | undefined> {
    const of = this.wiring.dateStanding;
    if (!of) return Promise.resolve(undefined);
    return this.store.withLock(async () => {
      await this.refresh();
      await this.importStored();
      return of(buildWorld(this.net.packInput(this.clock.now()), resolveConfig(this.engineConfig), localEmbed));
    });
  }

  /** Read the newest stored state without saving anything (like reviewQueue). */
  readState<T>(fn: (n: ConsentNetwork) => T): Promise<T> {
    return this.store.withLock(async () => {
      await this.importStored();
      return fn(this.net);
    });
  }

  /** Model-visible projection from the canonical snapshot, reauthorized inside its read lock. */
  sharedContext(memberId: string): Promise<TurnContext | null> {
    return this.store.withLock(async () => {
      await this.refresh();
      const e164 = this.addressOf(memberId);
      const accounts = this.host.accounts;
      // spec/sharedContext.md, "Only the canonical member of the requested app can receive context"
      const account = stepContext(initialContext, { type: "checkAccount", canReadAccount: !!e164 && !!accounts });
      if (account.phase !== "CheckingMembership" || !e164 || !accounts) return null;
      const binding = await accounts.activeMembership(this.app, {e164, personId: null});
      const membership = stepContext(account, { type: "checkMembership", exactMember: binding?.membership.memberId === memberId });
      if (membership.phase !== "CheckingMember" || !binding) return null;
      const snapshot = this.snap!;
      const leakIdx = this.turnLeakIndex(snapshot);
      const member = leakIdx.memberById.get(memberId as MemberId);
      if (!member) return null;
      const [canonical] = await this.scoped(tx => tx`select participation_state,participation_window,opted_out from network.members where app_id=${this.app.id} and id=${memberId}`);
      if (!canonical) return null;
      const participation = effectiveParticipation(canonical as {participation_state: typeof member.state; participation_window?:unknown; opted_out?:boolean},snapshot.now);
      const stateByMode = {
        ModeOpen: "open", ModeBusy: "busy", ModeTraveling: "traveling", ModePaused: "paused", ModeUnavailable: null,
      } as const satisfies Record<ContextMode, TurnContext["state"] | null>;
      const state = stateByMode[contextMode(participation.active, participation.window?.state ?? "", participation.state)];
      const memberContext = stepContext(membership, { type: "checkMember", memberAndModeExist: state !== null });
      if (memberContext.phase !== "CheckingLabels" || state === null) return null;
      const firstName = member.name.trim().split(/\s+/)[0] ?? "";
      const turnFacts = participation.window?.note ? [participation.window.note] : [];
      const turnBaseSafe = (text: string) =>
        outputLeaks(text, { forbidden: [e164, binding.person.id], facts: turnFacts, contacts: true }).length === 0
        && leakIdx.snapshotIdAndFactGuard.check(text).length === 0;
      const safe = (text: string) => turnBaseSafe(text) && !leakIdx.otherNamesLeak(text, memberId as MemberId, firstName);
      // spec/sharedContext.md, "Check the public labels and each confirmed shareable fact"
      const labels = stepContext(memberContext, { type: "checkLabels", labelsSafe: turnBaseSafe(firstName) });
      if (labels.phase !== "CheckingFacets") return null;
      const newest = (f: { observedAt?: number; validFrom?: number }) => f.observedAt ?? f.validFrom ?? 0;
      const candidateFacets = leakIdx.shareableConfirmedByMember.get(memberId as MemberId) ?? [];
      const facets = candidateFacets.filter(f => contextFacetEligible(f.memberId === memberId, f.scope === "shareable", f.confirmedByMember === true,
        !!f.sensitive, (f.validFrom === undefined || f.validFrom <= snapshot.now) && (f.validTo === undefined || f.validTo > snapshot.now)) && safe(f.value))
        .filter(f => f.value.length <= contextFacetSizeLimit)
        .sort((a, b) => newest(b) - newest(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .filter((f, rank) => contextFacetKept(rank, f.value.length)).map(f => f.value);
      const ready = stepContext(labels, { type: "checkFacets", facetCount: facets.length,
        oversized: facets.some(f => f.length > contextFacetSizeLimit),
      });
      if (ready.phase !== "ContextReady") return null;
      const present = presentInCity(snapshot, member.id, isCity(this.city) ? this.city : "nyc", snapshot.now, snapshot.now + 6 * DAY);
      const matchingOpen = present && (this.matchingAllowed || this.city === "nyc");
      const ageEligible = canBeMatched(await accounts.lowestAge(e164, binding.person));
      await this.importStored();
      const storedState = this.net.exportState();
      const minor = storedState.members.find(m => m.id === memberId)?.minor === true;
      const tz = CITY_TZ[isCity(this.city) ? this.city : "nyc"];
      const dayFmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" });
      const live = this.net.relayLiveMatches(memberId as MemberId).map(x => ({ ...x,
        day: `${x.meeting ? "meeting" : "introduced"} ${dayFmt.format(x.dayAt)}` }));
      const shown = live.flatMap(({ match, otherFirstName, day }) => {
        const sameName = live.filter(x => x.otherFirstName.toLowerCase() === otherFirstName.toLowerCase());
        const label = contextItemLabel(sameName.length, sameName.filter(x => x.day === day).length);
        if (label === "ItemLabelLeftOut") return [];
        const summary = label === "ItemLabelName" ? `Match with ${otherFirstName}` : `Match with ${otherFirstName} (${day})`;
        const itemSafe = (text: string) => turnBaseSafe(text) && !leakIdx.otherNamesLeak(text, memberId as MemberId, firstName, otherFirstName);
        return contextMatchItemShown(true, this.net.teenItemListed(match.id, ageEligible), !!otherFirstName && itemSafe(summary) && itemSafe(match.id)) ? [{ id: match.id, kind: "match", summary }] : [];
      });
      const listedIds = new Set(shown.map(item => item.id));
      const liveIds = new Set(live.map(item => item.match.id));
      for (const opp of storedState.opps) {
        if (listedIds.has(opp.id) || liveIds.has(opp.id) || !opp.participants.includes(memberId as MemberId)) continue;
        if (!this.net.teenItemListed(opp.id, ageEligible) || !turnBaseSafe(opp.id)) continue;
        const statusEntry = opp.status.find(([id]) => id === memberId);
        const probeSentAt = opp.sentAt?.[memberId as MemberId];
        const probeSent = probeSentAt !== undefined || opp.probeDelivery?.[memberId as MemberId] !== undefined;
        const probeOpen = probeSentAt === undefined
          || snapshot.now < probeSentAt + probeResponseMs(isDatingDomain(this.app.id), opp.plan === undefined && (opp.timeRetry?.includes(memberId as MemberId) ?? false));
        if (opp.stage === "probing" && opp.contacted.includes(memberId as MemberId) && statusEntry?.[1] === "probing" && probeSent && probeOpen) {
          const summary = "Pending introduction waiting for your reply";
          if (safe(summary)) {
            shown.push({ id: opp.id, kind: "probe", summary });
            listedIds.add(opp.id);
          }
        } else if (opp.stage === "scheduled" && opp.meetingAt !== undefined && opp.meetingAt > snapshot.now && statusEntry?.[1] === "yes") {
          const summary = `Upcoming meetup (${dayFmt.format(opp.meetingAt)})`;
          if (safe(summary)) {
            shown.push({ id: opp.id, kind: "booking", summary });
            listedIds.add(opp.id);
          }
        }
      }
      const activeItems = shown.slice(0, contextActiveItemCount(shown.length));
      return {
        firstName, city: member.homeCity, state, stateFrom: participation.active?participation.window!.from:null, stateUntil: participation.active?participation.window!.until:null, facets,
        activeItems: activeItems.length ? activeItems : null, singlePlayer: contextSinglePlayer(matchingOpen, matchingOpen && !minor && ageEligible),
      };
    });
  }

  private cachedLeakSig = "";
  private cachedLeakSnap?: WorldSnapshot;
  private cachedLeakIdx?: {
    memberById: Map<MemberId, WorldSnapshot["members"][number]>;
    shareableConfirmedByMember: Map<MemberId, WorldSnapshot["facets"]>;
    snapshotIdAndFactGuard: LeakGuard;
    otherNamesLeak: (text: string, callerId: MemberId, callerFirstName: string, allowedOtherFirstName?: string) => boolean;
  };

  private turnLeakIndex(snapshot: WorldSnapshot) {
    if (this.cachedLeakIdx && this.cachedLeakSnap && this.cachedLeakSnap.members === snapshot.members && this.cachedLeakSnap.facets === snapshot.facets) {
      return this.cachedLeakIdx;
    }
    let h1 = 0x811c9dc5, h2 = 0x811c9dc5;
    const mix = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
      }
    };
    for (let i = 0; i < snapshot.members.length; i++) {
      const m = snapshot.members[i]!;
      mix(m.id); mix("|"); mix(m.name); mix("|"); mix(m.homeCity ?? ""); mix("\n");
    }
    for (let i = 0; i < snapshot.facets.length; i++) {
      const f = snapshot.facets[i]!;
      mix(f.id); mix("|"); mix(f.scope);
      if (f.scope === "agent_private" || (f.scope === "shareable" && f.confirmedByMember === true && !f.sensitive)) {
        mix("|"); mix(f.value);
        mix("|"); mix(String(f.validFrom ?? "")); mix("|"); mix(String(f.validTo ?? ""));
      }
      mix("\n");
    }
    const sig = `${snapshot.members.length}:${snapshot.facets.length}:${h1.toString(16)}:${h2.toString(16)}`;
    if (this.cachedLeakIdx && this.cachedLeakSig === sig) return this.cachedLeakIdx;

    const memberById = new Map<MemberId, WorldSnapshot["members"][number]>();
    const allIds: string[] = [];
    const allNamesSet = new Set<string>();
    for (let i = 0; i < snapshot.members.length; i++) {
      const m = snapshot.members[i]!;
      memberById.set(m.id, m);
      allIds.push(m.id);
      const trimmed = m.name.trim();
      if (trimmed) allNamesSet.add(trimmed);
      const first = trimmed.split(/\s+/)[0] ?? "";
      if (first) allNamesSet.add(first);
    }
    const privateFacts: string[] = [];
    const shareableConfirmedByMember = new Map<MemberId, WorldSnapshot["facets"]>();
    for (let i = 0; i < snapshot.facets.length; i++) {
      const f = snapshot.facets[i]!;
      allIds.push(f.id);
      if (f.scope === "agent_private" && f.value) privateFacts.push(f.value);
      if (f.scope === "shareable" && f.confirmedByMember === true && !f.sensitive) {
        let arr = shareableConfirmedByMember.get(f.memberId);
        if (!arr) { arr = []; shareableConfirmedByMember.set(f.memberId, arr); }
        arr.push(f);
      }
    }
    const snapshotIdAndFactGuard = new LeakGuard({ exact: allIds, facts: privateFacts, contacts: false });
    const allNamesGuard = new LeakGuard({ exact: [...allNamesSet], contacts: false });
    const perCallerNameGuards = new Map<string, LeakGuard>();

    const otherNamesLeak = (text: string, callerId: MemberId, callerFirstName: string, allowedOtherFirstName = ""): boolean => {
      if (allNamesGuard.check(text).length === 0) return false;
      const firstLower = callerFirstName.toLowerCase();
      const allowLower = allowedOtherFirstName.toLowerCase();
      const cacheKey = `${callerId}|${firstLower}|${allowLower}`;
      let callerGuard = perCallerNameGuards.get(cacheKey);
      if (!callerGuard) {
        const otherNames: string[] = [];
        for (let i = 0; i < snapshot.members.length; i++) {
          const m = snapshot.members[i]!;
          if (m.id === callerId) continue;
          const trimmed = m.name.trim();
          const first = trimmed.split(/\s+/)[0] ?? "";
          if (trimmed && trimmed.toLowerCase() !== firstLower && trimmed.toLowerCase() !== allowLower) otherNames.push(trimmed);
          if (first && first.toLowerCase() !== firstLower && first.toLowerCase() !== allowLower) otherNames.push(first);
        }
        callerGuard = new LeakGuard({ exact: otherNames, contacts: false });
        if (perCallerNameGuards.size > 256) perCallerNameGuards.clear();
        perCallerNameGuards.set(cacheKey, callerGuard);
      }
      return callerGuard.check(text).length > 0;
    };

    this.cachedLeakSig = sig;
    this.cachedLeakSnap = snapshot;
    this.cachedLeakIdx = { memberById, shareableConfirmedByMember, snapshotIdAndFactGuard, otherNamesLeak };
    return this.cachedLeakIdx;
  }

  /** Health for the heartbeat alert (PRD 35.2): last tick, lock holder, backlog, refusals. Reads the stored state; changes nothing. */
  async health() {
    const key = `network-tick-${this.pg.id}`;
    const [holder] = await this.sql`select l.pid, a.application_name from pg_locks l join pg_stat_activity a on a.pid = l.pid
      where l.locktype = 'advisory' and l.granted and l.objsubid = 1
        and l.database = (select oid from pg_database where datname = current_database())
        and ((l.classid::bigint << 32) | l.objid::bigint) = hashtext(${key})::bigint limit 1`;
    const [saved, statuses, capital] = await this.scoped(async tx => [
      (await tx`select saved_at from network.network_state where id = ${this.pg.id}`)[0],
      await tx`select msg.status, count(*)::int as n from network.messages msg
        join network.members m on m.app_id = msg.app_id and m.id = msg.member_id
        where msg.app_id = ${this.app.id} and msg.direction = 'outbound' and m.home_city = any(${tx.array([...this.cities], "TEXT")})
        group by msg.status`,
      (await tx`select count(*)::int as n from network.capital_events where app_id = ${this.app.id}`)[0],
    ]);
    const state = await this.loadState();
    const now = this.clock.now();
    const open = state?.opps.filter(o => o.stage === "review" && o.review) ?? [];
    const review = open.filter(o => reviewStateOf(o).phase === "HeldForStaff");
    const awaiting = open.filter(o => reviewStateOf(o).phase === "AwaitingJudge");
    const exceptionsOverdue = review.filter(o => now >= o.review!.deadline).length;
    const byStatus = Object.fromEntries((statuses as any[]).map(r => [r.status, r.n]));
    const channel = Object.fromEntries(Object.entries(byStatus).filter(([s]) => /^(refused|suppressed|parked|blocked|failed|held|expired)/.test(s)));
    return {
      ok: true, instance: this.host.instance, network: this.id, app: this.app.id, city: this.city, channel: this.adapter.name,
      reviewJudge: { awaiting: awaiting.length, oldestAwaitingMs: awaiting.length ? now - Math.min(...awaiting.map(o => o.review!.judgeWaitFrom ?? o.review!.queuedAt)) : null,
        exceptions: review.length, exceptionsOverdue },
      matchingAllowed: this.matchingAllowed,
      matchingEnabled: this.matchingAllowed && (state?.matchingEnabled ?? this.net.matchingEnabled()),
      teenIntrosEnabled: teenFriendApp(this.app.id) && !storedTeenStop(state),
      lastTick: { thisInstance: this.lastTick ?? null, stored: state?.lastTick || null, savedAt: saved ? new Date((saved as any).saved_at).getTime() : null },
      lockHolder: holder ? { pid: holder.pid, application: holder.application_name } : null,
      backlog: {
        review: review.length, reviewOverdue: exceptionsOverdue, deferred: state?.deferred.length ?? 0,
        outboundWaiting: WAITING_STATUSES.reduce((n, st) => n + (byStatus[st] ?? 0), 0) + this.retry.length,
      },
      refusals: { sendRefused: state?.counters.sendRefused ?? 0, guardBlocked: state?.counters.guardBlocked ?? 0, channel },
      capital: { stored: (capital as any)?.n ?? 0, rejected: this.capital.rejected() },
    };
  }
}

