import { publicAppId } from "../../core/src/types.ts";
import { styleViolations } from "../../core/src/smsCopy.ts";
import { PROFILE_REVIEW_WITHDRAWAL_PATH, parseProfileReviewWithdrawalProof } from "@thenetwork/core/svc/profile-review-withdrawal";
import { profileSuggestionWithdrawalEndpoint } from "./profile-suggestion-withdrawal-endpoint.ts";
import type { SuggestionWithdrawalOwnerResolver } from "./profile-review-factory.ts";
import { PROFILE_REVIEW_DISCONNECT_PATH, parseProfileReviewDisconnectProof } from "@thenetwork/core/svc/profile-review-disconnect";
import { profileSuggestionDisconnectEndpoint, type SuggestionRevokedOwnerResolver } from "./profile-suggestion-disconnect-endpoint.ts";
import { createHash, createHmac, createSecretKey, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { signCalendarToken, verifyCalendarToken } from "@thenetwork/core/runtime/calendar-token";
import { isDeepStrictEqual } from "node:util";
import {
  APP_TO_DOMAIN, buildMeetupIcs, buildMemberExpectationScript, buildPostEventExternalInviteMessage, buildQualityGatedNetworkInviteScript, canonicalizeTagInput, checkChildcareOrRideshareBoundary, checkExternalEventT24Quorum, DAY, DEFAULT_MATCHMAKER_REGISTRY, DEFAULT_MODEL, dispatchLumaCancelEvent, dispatchLumaCreateEvent, dispatchLumaUpdateGuestStatus, dispatchMeetupCancelEvent, dispatchMeetupCreateEvent, dispatchMeetupPollRsvps, DOMAIN_LABELS, DOMAIN_TO_APP, evaluateOpportunityRoute, EXTERNAL_PROSPECT_QUALITY_FLOOR, externalDefaultMinInNetwork, formatAnchorOrQuorumCancel, frontierJudgeLLM, getCity, getCityIds, HOUR, isCareerDomain, isCity, isLoveDomain, isDevLoopbackUrl, isFriendshipDomain, isFrontierProvider, isFrontierReviewModel, isLoopbackHostname, isMinor, isTagAllowedInContext, judgeLLM, judgeModelOf, LAUNCH_CITIES, LeakGuard, LLMBudget, localParts, MeetupIcsLeakError, normalizeLumaWebhookEvent, privacyScopeForTag, providerKeyPresent, RealClock, recommenderLLM, scoreExternalProspect, TAG_BY_ID, timeZoneOf, UNDER_18_AGE_DECLINE, UNDER_MIN_AGE_DECLINE, verifyLumaProviderWebhookSignature, verifyLumaWebhookSignature,
  type City, type CityId, type Clock, type DomainId, type ExchangeSubCategory, type ExternalEventDraft, type ExternalEventSource, type ExternalProspectMemberCriteria, type ExternalProspectPlatform, type ExternalProspectRecord, type ExternalRecDomain, type ExternalRecKind, type ExternalSourcingState, type Intent, type LLM, type MemberGender, type MemberId, type MemberWorkModes, type ParticipationState, type PersonaHealthStatus, type Preferences, type StructuredTagRecord, type TagLaneContext, type VenueCategory, type VenuePriceTier, type VenueRecord, type VenueStatus,
} from "@thenetwork/core";
import type { BufferedTrajectoryWriter } from "@thenetwork/core/trajectory";
import { isProtectedCulturalFacet, maxActiveTagsPerMember, TAG_FACET_TO_SPEC } from "../../core/src/tags/ontology.ts";
import { modelReviewJudge, REVIEW_JUDGE_REVIEWER, type ReviewJudge } from "../../engine/src/reviewJudge.ts";
import { engineJudgeLimitsFromEnv, llmUsageForDay, ReviewJudgeWorker, reviewJudgeLimitsFromEnv } from "./review-judge.ts";
import { ALLOWED_CATEGORIES, isValidWorkVideoLink, pendingReportReplyNames, storedInviterCurrent, type ActionResult, type AgentStandingResult, type NetworkOptions, type NetworkState, type PendingReportChoice, type ReviewDecision, type ReviewOptions, type StandingView } from "../src/network.ts";
import { brandOf, copy as ntwrkCopy, copyFor, ELIZA_NOTICE, type Copy } from "../src/copy.ts";
import { personDailyCap } from "@thenetwork/core/rules/outreachPolicy";
import { personMinorSignalEndsEverywhere, sharedReportRoute } from "@thenetwork/core/rules/safetyCase";
import { inboundMayCommand } from "@thenetwork/core/rules/postingPolicy";
import { inboundBody } from "@thenetwork/core/rules/mcpProfileSubmission";
import {
  carryTrustHoldOnAppLeave, durableStaffHoldLiftAllowed, durableStaffHoldScope, initial as initialStaffSafety, staffAgeAppCleared, staffAgeClearSummary, staffAgeMayReviewReports,
  staffMinorReportDismissible, staffSafetyActionReach, staffSafetyAuditScope, staffSafetyMembershipLive, staffSafetyReportFor, staffSafetySelectsTarget,
  step as stepStaffSafety,
} from "@thenetwork/core/rules/staffSafetyService";
import { checkStaffHoldProjection, currentStaffHold, liftStaffHold, recordCarriedTrustHold, recordStaffHold, StaffHoldStateChanged } from "./staff-safety-holds.ts";
import { readLumaGuest } from "./luma-guest.ts";
import { parseLumaRsvpCommand, reviewLumaRsvp } from "./luma-rsvp-review.ts";
import { archivedReportSubject, carryReportRestrictions, dismissReportRestriction, holdFromArchivedReport } from "./report-safety-carryover.ts";
import { inboxKeepMs, platformKeepMs, stopHintWindowMs } from "@thenetwork/core/rules/platformRetention";
import { refusedCommandPasses, standingIntentReplayAllowed } from "@thenetwork/core/rules/standingIntentManagement";
import { canSaveCofounderIntent, cofounderIntentBlocksNew } from "@thenetwork/core/rules/cofounderIntent";
import { standingIntentPhaseAt } from "../../core/src/standing-intent.ts";
import { homeHelpOfferChangeAllowed } from "@thenetwork/core/rules/boundedHelp";
import { projectInvitationWelcome, projectRemoteInvitationNotice } from "@thenetwork/core/rules/invitationJoinProjection";
import { forgetEndsAppAccess, profileAgeCounts, publicSignupUsesBrowser } from "@thenetwork/core/rules/siteEnrollment";
import { ageAnswer, agesStated, allergyRetracted, birthChoiceAnswer, birthDateIn, birthDateStated, birthYearAge, classify, extractRedLineTags, isBirthChoiceReply, type UnclearBirthDate, unclearBirthDateAnswer } from "../src/classify.ts";
import * as BirthDay from "../../core/src/birth-date.ts";
import { standingIntentCommand } from "../src/standing-intents.ts";
import { cancelTravelPresence, saveTravelPresence, travelCancellationCommand, travelOwner, travelPresenceCommand } from "./travel-presence.ts";
import { soloReplyReplayAllowed } from "@thenetwork/core/rules/soloConcierge";
import { readSoloConciergePlan, soloConciergeReply, soloConciergeRequest, soloVenueFallbacks } from "./solo-concierge.ts";
import { purgeExpiredVenueCache } from "@thenetwork/platform/venue-store";
import { applyCareerGigSearchCommand, namesCareerGigSearch, careerGigSearchCommand, careerGigSearchReplyCurrent, purgeCareerGigDrafts } from "./career-gig-search.ts";
import { canonicalExchangeRef, defaultExchangeTtlMs, EXCHANGE_REF_RE, parseExchangeCommand, resolveMemberExchangeTarget } from "../src/exchange.ts";
import { createExchangeItem, enqueueIsoWakeupRechecks, exchangeMemberSafetyProblem, findIsoWakeupCandidates, getExchangeItemByRef, handleExchangeStaff, listActiveExchangeItemsForCity, listMemberExchangeItems, publishExchangeDraft, purgeExpiredExchangeItems, renewExchangeItem, resolveMemberQualityBand, updateExchangeItemStatus, writeExchangeStaffAudit } from "./exchange-store.ts";
import {
  ExternalFallbackOrchestrator,
  isSimulatedExternalProviderAllowed,
  parseFallbackSmsCommand,
  purgeExpiredExternalRecCache,
  SimulatedExternalProviderForbiddenError,
  type SupplyGapPocketSignal,
} from "./fallback.ts";
import {
  ExternalMatchmakerRunner,
  isAutonomousExternalMatchmakerEnabled,
  isSyntheticProspectSimulationAllowed,
  SyntheticProspectSimulationForbiddenError,
  type ExternalMatchmakerTickOptions,
  type ExternalMatchmakerTickResult,
  type SparseMemberSourcingRequest,
} from "./external-matchmaker-runner.ts";
import {
  parseWorkEmailWebhookEvent,
  videoMeetingTransportFromEnv,
  workEmailTagValue,
  workEmailTransportFromEnv,
  type VideoMeetingTransport,
  type WorkEmailBounceEvent,
  type WorkEmailTransport,
  type WorkEmailWebhookEvent,
} from "./work-comms.ts";
import type { ExternalFeedbackInput, PublicUpdate, SubmitProfileExtras } from "@thenetwork/mcp/hooks";
import { NetworkRuntime, type RuntimeHost, type StagedMemberInvitation } from "./runtime.ts";
import { inviteReviewCommand, isMemberInvitationLink, memberInvitationLink, type InviteRelationship, type MemberInviteEvidence, type MemberInviteRequest } from "../src/invitation.ts";
import { automatedFacetPredicate, birthColumns, birthFieldsOf, effectiveAgeOf, effectiveParticipation, type AgeRow } from "./snapshot.ts";
import { storedTeenStatus, type StoredTeenStatus } from "./teen-roster.ts";
import { teenIntroSwitchAllowed } from "@thenetwork/core/rules/teenIntroSwitch";
import { teenFriendApp } from "@thenetwork/core/rules/matchLane";
import { ProfileSuggestions, type SuggestionAuthorization } from "./profile-suggestions.ts";
import { profileReviewFromEnv } from "./profile-review-factory.ts";
import { profileReadRequest, savedProfileText } from "./profile-read.ts";
import { step as stepProfileRead } from "@thenetwork/core/rules/savedProfileRead";
import { profileFactEditMayRead, profileFactEditMayReplay } from "@thenetwork/core/rules/profileFactEdit";
import {
  firstNoShowStrikes,
  repeatNoShowStrikes,
} from "@thenetwork/core/rules/qualityAndLeague";
import {
  recordReliabilityChange,
  RELIABILITY_TIME_DECAY_DAYS,
  reliabilityNoticeMessage,
  reliabilityRecoveryInfo,
  type ReliabilityRecoveryInfo,
} from "../src/member-reliability.ts";
import { extractMemberDealbreakers, memberCommandOwner, memberQuestion, networkQaCommand, publicNetworkAnswer, reliabilityDisputeCommand, vouchMemberCommand } from "./member-command.ts";
import { formatIssueVouchReply, formatMyVouchesReply, VouchingStore } from "./vouching-store.ts";
import type { NetworkVouchingModeSetting } from "../src/vouching-modes.ts";
import { participationCommand, saveParticipationControl } from "./participation-controls.ts";
import { agentSignalsOpenCase, handleAgentSignalReview, parseAgentSignals, recordAgentSignals } from "./agent-signals.ts";
import { turnWatchMetrics } from "./turn-watch.ts";
import { MEMBER_FACT_PAGE_SIZE, memberFactCommand, memberFactEditPrompt, memberFactListText, memberFactReply, type MemberFactCommand } from "./member-fact-command.ts";
import { ProfileFactEdits } from "./profile-fact-edits.ts";
import { receiptAccepted } from "@thenetwork/core/rules/turnReceipt";
import { collectedReplyMayLeave, directReplyCollectable, openReplayAnswer, storedReplyAdmitted } from "@thenetwork/core/rules/signedInbox";
import { openTurnAnswer, unavailableReplySent } from "@thenetwork/core/rules/sharedContext";
import { recordSignedTurnReceipt } from "../../core/src/vibe/turnReceiptShell.js";
import {
  bindTextJoinMember, checkExplicitRoute, checkFallbackRoute, firstContactMayCheckAge, firstContactNoticeAllowed, initial as textJoinInitial, initialRoute,
  answersServiceOffer, namedOtherApp, networkEnrollmentAllowed, openRouteOpportunityStates, otherAppAllowed, otherAppEnrollment, pendingMatchesApp, preparedCareerTextNamesApp, shouldReadLookingFor,
  sendAgeDecline, shouldReadPendingAnswer, step as stepTextJoin, textJoinKeepsMemberId, birthdayRecorded, joinBirthDateKept, joinTypedAgeKept, type JoinMembership, type MinorNotice,
} from "@thenetwork/core/rules/textEnrollment";
import { checkLineAge, checkLineBan, checkLineInviteDecline, checkLineNumberHold, initial as lineGateStart, leaveReply, lineHeldNumberGetsHelp, lineNumberHoldReadNeeded, conversationReturnsToNetwork, readLineCommand, requestGoesToGroup, safetyAnswerClaims, safetyAppReadNeeded, safetyClaimLeads, safetyCommandClaims, safetyRouteReadNeeded, type LineCommand } from "@thenetwork/core/rules/lineRouting";
import { inboundReleasesHeldTexts } from "@thenetwork/core/rules/outboundAdmission";
import { Inbox, type CollectedReply, type AtomicReplyReason } from "./inbox.ts";
import { staffDecideInvitationReview, staffInvitationReviewQueue } from "./invitation-review.ts";
import { auditSeedInvitationBatch, seedInvitationBatch } from "./seed-invitation-route.ts";
import { ExpectedMemberInvitations } from "./expected-invitation-store.ts";
import { memberInviteHeldLinkMayRelease } from "@thenetwork/core/rules/memberInvitation";
import { memberInviteDeliveryCommand, memberInviteDeliveryPrompt, memberInviteDeliveryPromptCode, memberInviteDeliveryReply, type MemberInviteDeliveryCommand } from "./member-invite-delivery-command.ts";
import { calendarInviteRequest, calendarReplyCurrent, issueCalendarInvite, requestedCalendarFile } from "./calendar-invite.ts";
import { queueReviewedGatheringInvitations } from "./monthly-gathering-delivery.ts";
import { gatheringFollowupCommand, gatheringFollowupReplyCurrent, gatheringFollowupRequested, saveGatheringFollowup } from "./monthly-gathering-followup.ts";
import { handleMonthlyGatheringGrouping } from "./monthly-gathering-grouping.ts";
import { handleMonthlyGatheringInvitationReview } from "./monthly-gathering-invitation-review.ts";
import { queueGatheringNotices } from "./monthly-gathering-notices.ts";
import { eligibleGatheringInvitees, readGatheringInvitees } from "./monthly-gathering-priority.ts";
import { handleMonthlyGatherings } from "./monthly-gatherings.ts";
import { gatheringRsvpCommand, gatheringRsvpReplyCurrent, gatheringRsvpRoster, rankGatheringInvitees, saveGatheringRsvp } from "./monthly-gathering-rsvp.ts";
import { calendarPreferenceCommand } from "../../core/src/calendar-free-busy.ts";
import { calendarOwnerPath } from "@thenetwork/core/rules/calendarFreeBusy";
import type { CalendarOwnerRequest, CalendarSchedulingOwner } from "@thenetwork/core/svc/calendar-scheduling";
import { calendarSchedulingBridgeFromEnv, type CalendarSchedulingBridge } from "./calendar-scheduling.ts";
import { BOUNDED_HOME_HELP_CLARIFICATION, boundedHomeHelpCommand, boundedHomeHelpDraft, type BoundedHomeHelpCommand } from "./bounded-home-help-intake.ts";
import { boundedHomeHelpSenderCurrent, createBoundedHomeHelpAuthority } from "./bounded-home-help-authority.ts";
import { handleBoundedHomeHelpStaff, writeBoundedHomeHelpStaffAudit } from "./bounded-home-help-staff.ts";
import { handlePrivacyStaff, replayPrivacyAtStart } from "./privacy-staff.ts";
import { BOUNDED_HOME_HELP_CONSENT_CLARIFICATION, boundedHomeHelpConsentCard, boundedHomeHelpConsentCommand,
  boundedHomeHelpConsentReply, homeHelpPlanCode, homeHelpPlanId, type BoundedHomeHelpConsentCommand } from "./bounded-home-help-consent-command.ts";
import { queueReviewedHomeHelp, reconcileHomeHelpDelivery, stageApprovedHomeHelp } from "./bounded-home-help-delivery.ts";
import { homeHelpAddressReply, homeHelpAddressStatus, homeHelpAddressStepOf } from "./bounded-home-help-address.ts";
import { BoundedHomeHelp } from "../src/bounded-help.ts";
import { BoundedHomeHelpConsent, type HomeHelpConsentKey } from "../src/bounded-home-help-consent.ts";
import { BoundedHomeHelpVenue } from "../src/bounded-home-help-venue.ts";
import { networkRoutePolicy, routeEnvelopeAllowed, sameNetworkAuthority, type NetworkRoutePolicy } from "./route-authority.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, SET_STATE_PATH, SIGNALS_PATH, UPDATES_PATH, type SetStateRequest, type TurnReceiptRequest } from "@thenetwork/core/svc/contract";
import { cloudJson, parseCloudJson, type TurnRequest, type TurnResponse } from "@thenetwork/core/svc/cloud";
import { SVC_MIN_SECRET, svcVerify } from "@thenetwork/core/svc/svc-auth";
import { readCapped, readCappedText } from "@thenetwork/core/body";
import { ADULT_AGE, canBeMatched, canJoin } from "../../core/src/policy.ts";
import { CostLedger, costRatesFromEnv, dayOf, PgCostSink } from "./cost.ts";
import { BlooioAdapter, collectedReplyGuard, isStaticComplianceCopy, originalBookingNoticeStale, type ChannelAdapter, type DirectKind, type Outbound } from "./channel.ts";
import { peerOpportunityContactRestricted } from "./peer-opportunity-admission.ts";
import { parseRescheduleCommand, RESCHEDULE_QUEUE_PREFIX } from "../src/rescheduling.ts";
import { tzForCity } from "../src/outreach.ts";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";
import { APP_IDS, APPS, DEFAULT_SLA_HOURS, defaultDomainsForBrand, DOMAIN_ALIAS_PATTERNS, DOMAIN_IDS, isAppId, keywordApp, enrollmentApps, parseDomainCommand, parseJoinWithDraft, prefixedAppDomain, splitNetworkId, stagingSiteOrigins, type AppId, type AppInfo, type DomainCommand } from "@thenetwork/platform/apps";
import { ZIPS } from "../../engine/src/packs/love/zips.ts";
import { extractSmsAttribution } from "@thenetwork/platform/attribution-tag";
import { handleGtmBridgeRequest, isBridgeDigestSuppressed, isGtmBridgePath, recordBridgeSuppressionDigest } from "./gtm-bridge.ts";
import { agePolicySummary, allowMinorsFromEnv, minJoinAgeForPolicy } from "../src/age-launch-policy.ts";
import {
  createPgStripeIdentityStore,
  handleStripeIdentityHttpRequest,
  STRIPE_IDENTITY_WEBHOOK_PATH,
  type StripeIdentityStore,
} from "./stripe-identity.ts";
import { isPostingCommand } from "../src/jobs.ts";
import { Accounts, homeCityOf, joinProfileText, JoinReviewRequired, type AccountHooks, type EnrollmentReferral, type ExtraDomainProvisionContext, type HomeInput, type JoinAttributionContext, type JoinHookContext, type MemberHookContext, type TeenAgeFacts, type UpdateMemberDomainsResult, type Who } from "@thenetwork/platform/accounts";
import {
  consumeMemberInvitation, findApprovedMemberInvitationReview, findMemberInvitation, holdMemberInvitation, InvitationUnavailable,
  memberInvitationHash, memberInvitationReviewId, memberInvitationReviewStatus, newMemberInvitation, purgeExpiredMemberInvitationReviews,
  releaseMemberInvitationReview, storeMemberInvitation, type ReferralJoin,
} from "@thenetwork/platform/invite-links";
import { SeedInvitations } from "@thenetwork/platform/seed-invitations";
import { ageRecordOf, canJoinApp, effectiveAgeAt, joinAgeCheck, lowestAge } from "@thenetwork/platform/age";
import { detectKeyword as platformKeyword, isAppScopedLeaveOptOut, isGloballyStopped, keywordEvent, leaveTarget, type Keyword, resolveConsent, type ConsentEvent, type StopScope } from "@thenetwork/platform/consent";
import { devShortcutsAllowed, isProduction, MIN_SECRET_LENGTH, platformEnv, type Env } from "@thenetwork/platform/env";
import { keyedHash, maskPhone, normalizePhone, safeEqual } from "@thenetwork/platform/phone";
import { ledgerOptedOut, PgPeopleStore } from "@thenetwork/platform/postgres";
import { staffAgeCheckCurrent } from "@thenetwork/core/rules/consoleMemberView";
import { ageOnDay, confirmedUnderage, minMemberAge, recordedChatAge, textUseAllowedAtAge } from "@thenetwork/core/rules/memberAge";
import type { Membership, PeopleStore, PendingText, Person, SignupBirth } from "@thenetwork/platform/store";
import { createPublicApi, type HomeHelpVenueAnswer, type HomeHelpVenueRequest, type MemberParticipation, type PublicApi, type PublicApiOptions } from "@thenetwork/platform/api";
import { otpProviderFromEnv } from "@thenetwork/platform/otp";
import { turnstileFromEnv } from "@thenetwork/platform/turnstile";
import type { PeerInfo } from "@thenetwork/platform/api";
import { PHOTO_APPS, PgPhotoStore, PhotoService, photoStorageFromEnv, type PhotoRater, type PhotoRefusal, type PhotoStorage } from "@thenetwork/platform/photos";
import { PhotoRelayService, PgPhotoRelayStore, type PhotoRelayItem } from "@thenetwork/platform/photo-relay";
import { PhotoPages } from "@thenetwork/platform/photo-pages";
import { photoScreenFromEnv, type PhotoScreen } from "@thenetwork/platform/photo-screen";
import { PhotoUploadLinks } from "@thenetwork/platform/photo-upload-link";
import { APPEARANCE_PREFIX, appearanceFacet, appearanceLeak, type AppearanceScore, type PhotoReadinessDiagnostic, type RatingSubject } from "../../engine/src/packs/love/appearance.ts";
import { emptyStateCoachingText, parsePhotoReadiness, photoReadinessFacet, photoReadinessFacetId, resolveLovePhotoReadiness } from "./readiness-coaching.ts";
import { memberExportFacetAllowed, memberExportGatheringsAllowed } from "@thenetwork/core/rules/accountPrivacy";
import { fetchMediaCapped, PHOTO_APP, PhotoIntake, type PhotoIntakeDeps } from "./photoIntake.ts";
import { phoneChangeLinkReply, phoneChangeLinkRequest } from "./phone-change-link.ts";
import { sweepPhotos } from "./photoSweep.ts";
import { PHOTO_RELAY_TEXT, PhotoRelayFlow, type PhotoRequestStatus } from "./photoRelayFlow.ts";
import type { LeakContext, PhotoHoldingsView } from "@thenetwork/mcp/hooks";
import { textPhotoLineAllowed } from "@thenetwork/core/rules/photoPolicy";
import { biasAlerts, biasReport, type BiasMember, type StoredBiasReport } from "./bias.ts";
import { weeklyBiasDue } from "@thenetwork/core/rules/weeklyBias";
import { waitExceedsSla } from "@thenetwork/core/rules/operationsTiming";
import { applyBaseProfileGrants } from "./base-profile-share.ts";
import { dropSharedTags, GROUP_APPS, joinedGroup, sharedFactTags, shareExplicitTagsWithGroups, type SharedGroupDeps } from "./shared-groups.ts";
import { collectSharedBaseProfile, propagateSharedUpdateToEnabledLanes, syncSharedProfileToTarget, type UnifiedProfileDeps } from "./unified-profile.ts";
import { ConnectedSourcesService, isValidGoogleCapability, isValidSyncMode, type GoogleConnectCapability } from "./connected-sources.ts";
import { unshareRevokesGrant } from "@thenetwork/core/rules/baseProfileShare";
import type { Ban } from "@thenetwork/platform/store";
import { parseBlooioWebhook, SIGNATURE_HEADER, verifyBlooioSignature } from "@thenetwork/blooio/webhook";
import { normalizeAddress } from "@thenetwork/blooio/phone";
import { gatewayReceiptMoves, recipientWindowHasher, type QueueRow, type RecipientWindowKey } from "@thenetwork/blooio/queue";
import { resolveTimeZone } from "@thenetwork/blooio/quiet-hours";
import { hasActiveLocalAgent, Notifier, parseSavedQuietHours, type Channel, type InboxItem, type NotifyStore, type OutboundSink, type Recipient, type Surface, type SurfacePrefs } from "@thenetwork/notify";
import { PgNotifyStore } from "@thenetwork/notify/postgres";
import { type ConnectorUpdateOutcome, connectorUpdateMarkedSeen, connectorUpdateOutcome } from "@thenetwork/core/rules/connectorTools";
import { passesOutputGate } from "@thenetwork/core/model-output";
import { forgetUnboundPhoneConnectorData } from "@thenetwork/mcp/postgres";
import {
  appAllowsInboxItem, inboxOpportunityAllowsUpdate, mayShowThreadUpdate, networkTextCanProduceInboxItem,
  networkTextProjection, networkTextSummaryLimit, threadUpdatePageSize,
} from "@thenetwork/core/rules/notificationAcknowledgement";
import { threadUpdateBody, threadUpdateReceipt, threadUpdateReplyId, threadUpdateRequested, unpreviewedThreadUpdates } from "./thread-updates.ts";
import { LEARNING_CONSENT_CONTEXT_PATH } from "@thenetwork/core/svc/learning-consent-context";
import { learningConsentContextEndpoint } from "./learning-consent-context-endpoint.ts";
import { SUGGESTION_PATH, profileSuggestionEndpoint, type SuggestionIdentityResolver } from "./profile-suggestion-endpoint.ts";
import { RELAY_PATH, relayClassifierFromEnv, relayEndpoint } from "./relay-endpoint.ts";
import { jobPostingRoutes } from "./postings.ts";
import { EmployerEmailVerifier, type EmployerVerifyConfirmResult, type EmployerVerifyStartResult } from "./employer-verification.ts";
import { applyCareerSearchCommand, namesCareerSearch, careerSearchCommand, careerSearchReplyCurrent, purgeCareerSearchDrafts } from "./career-candidate-search.ts";
import type { RelayClassifierHook } from "../../engine/src/relay.ts";
import { qualifiedJudge, readJudgeQualifications, type JudgeQualification } from "./review-qualified.ts";
import type { ChannelEvent } from "@thenetwork/blooio/types";
// The Observatory's staff auth (per-app role grants) and audit sink, so the console and the service agree.
import { allowed, authenticate, globalRolesFor, hasEverywhere, parseGrant, PgAudit, rolesFor, staffUser, type AuditSink } from "@thenetwork/platform/staff";
import { serviceTokenGrants } from "./line-staff-boot.ts";
import { serviceStaffStep } from "./staff-step.ts";
import { staffStepActorAccepted, staffStepAdmitted, staffStepRoles, type StepActor } from "@thenetwork/core/rules/staffPermissions";
import type { AuditEntry, RoleGrant, StaffRole, StaffUser } from "@thenetwork/platform/staff-types";
import { PgMeetupStore, type ExternalEventStatus } from "./meetup-store.ts";
import {
  CompositeVenueProvider,
  GooglePlacesProvider,
  YelpFusionProvider,
  type VenueExternalProvider,
} from "@thenetwork/platform/venue-provider";

/** The homes a conversation can have; each belongs to exactly one network of an app (runtimeForHome). */
export const CONVERSATION_CITIES: readonly City[] = LAUNCH_CITIES;
const conversationCities = (): readonly CityId[] => getCityIds();

export { NetworkRuntime } from "./runtime.ts";
type Row = Record<string, unknown>;
const MAX_BODY_BYTES = 256 * 1024;

export type MemberTagCommand =
  | { readonly kind: "list"; readonly page?: number }
  | { readonly kind: "cli"; readonly action: "add" | "remove"; readonly phrase: string }
  | { readonly kind: "natural"; readonly add: readonly string[]; readonly remove: readonly string[] };

const TAG_LIST_RE = /^(?:my|show|list)\s+(?:my\s+)?tags(?:\s+([1-9]\d{0,2}))?[.!?]*$/i;
const TAG_CLI_RE = /^(add|remove)\s+tag\s+(.+?)[.!?]*$/i;
const TAG_NATURAL_REMOVE_RE = /^(?:(?:please|can you|could you|would you)\s+)*(?:(?:i(?:'ve|\s+have)?\s+)?(?:stopped|quit|dropped)|(?:i(?:'m|\s+am)?\s+)?(?:no\s+longer\s+into|not\s+(?:really\s+)?into)|drop|remove|delete|take\s+off|take\s+out)\s+([a-z0-9][a-z0-9 '&/+.-]{1,36}?)(?:\s+(?:anymore|now|lately|from\s+(?:my\s+)?(?:tags|interests|profile|bio|saved\s+note|note)))?$/i;
const TAG_NATURAL_TAKE_OFF_RE = /^(?:(?:please|can you|could you|would you)\s+)*take\s+([a-z0-9][a-z0-9 '&/+.-]{1,36}?)\s+off(?:\s+(?:my\s+)?(?:tags|interests|profile|bio|saved\s+note|note))?$/i;
const TAG_NATURAL_ADD_RE = /^(?:(?:please|can you|could you|would you)\s+)*(?:(?:i(?:'m|\s+am)?\s+)?(?:really\s+|super\s+|mostly\s+|now\s+)?(?:into|loving)|(?:i\s+)?(?:got\s+into|started)|add)\s+([a-z0-9][a-z0-9 '&/+.-]{1,36}?)(?:\s+(?:now|lately|to\s+(?:my\s+)?(?:tags|interests|profile|bio|note)))?$/i;
const TAG_NATURAL_SPEAK_REMOVE_RE = /^(?:i\s+)?(?:don'?t|do\s+not|no\s+longer|never)\s+(?:speak|speaks)\s+([a-z0-9][a-z0-9 '&/+.-]{1,36}?)(?:\s+anymore)?$/i;
const TAG_ANAPHORIC_REMOVE_RE = /^(?:(?:i(?:'m|\s+am)?\s+)?(?:no\s+longer\s+into|not\s+(?:really\s+)?into)|(?:i\s+)?(?:don'?t|do\s+not)\s+(?:really\s+)?(?:like|do|want|enjoy)|(?:i(?:'ve|\s+have)?\s+)?(?:stopped|quit)(?:\s+doing)?)\s+(?:it|that|them|those)(?:\s+(?:anymore|now|lately|either))?$/i;

export function parseMemberTagCommand(text: string): MemberTagCommand | undefined {
  const raw = text.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!raw || raw.length > 140) return undefined;
  const list = TAG_LIST_RE.exec(raw);
  if (list) return list[1] ? { kind: "list", page: Number(list[1]) } : { kind: "list" };
  const cli = TAG_CLI_RE.exec(raw);
  if (cli) {
    return { kind: "cli", action: cli[1]!.toLowerCase() as "add" | "remove", phrase: cli[2]!.trim() };
  }
  if (raw.includes("?")) return undefined;
  const clauses = raw
    .replace(/[.!]+$/, "")
    .split(/\s*(?:,|;|\band\b|\bbut\b)\s*/i)
    .map(c => c.trim())
    .filter(Boolean);
  if (clauses.length === 0 || clauses.length > 3) return undefined;
  const add: string[] = [];
  const remove: string[] = [];
  for (const clause of clauses) {
    const speakRem = TAG_NATURAL_SPEAK_REMOVE_RE.exec(clause);
    if (speakRem) {
      const phrase = speakRem[1]!.trim();
      if (!canonicalizeTagInput(phrase)) return undefined;
      remove.push(phrase);
      continue;
    }
    if (remove.length > 0 && TAG_ANAPHORIC_REMOVE_RE.test(clause)) {
      continue;
    }
    const rem = TAG_NATURAL_REMOVE_RE.exec(clause) ?? TAG_NATURAL_TAKE_OFF_RE.exec(clause);
    if (rem) {
      const phrase = rem[1]!.trim().replace(/^(?:speaking|speak|playing|doing)\s+/i, "");
      if (!canonicalizeTagInput(phrase)) return undefined;
      remove.push(phrase);
      continue;
    }
    const ins = TAG_NATURAL_ADD_RE.exec(clause);
    if (ins) {
      const phrase = ins[1]!.trim();
      if (!canonicalizeTagInput(phrase)) return undefined;
      add.push(phrase);
      continue;
    }
    return undefined;
  }
  if (add.length === 0 && remove.length === 0) return undefined;
  return { kind: "natural", add, remove };
}

export const CONTEXT_UNAVAILABLE_REPLY = "Sorry, I can't help with that right now. Please try again later.";
const contextUnavailableReply = (id: string): CollectedReply => ({id: `sys:${id}:context`, body: CONTEXT_UNAVAILABLE_REPLY, kind: "reply"});
export const WEBHOOK_PATH = "/webhooks/blooio";
export const LUMA_WEBHOOK_PATH = "/webhooks/luma";
export const WORK_EMAIL_WEBHOOK_PATH = "/webhooks/work-email";

function applyLaunchAgePolicy(apps: Record<AppId, AppInfo>, env: Env): Record<AppId, AppInfo> {
  const minJoin = minJoinAgeForPolicy(allowMinorsFromEnv(env));
  const out = {} as Record<AppId, AppInfo>;
  for (const id of APP_IDS) {
    const app = apps[id];
    if (app.minJoinAge >= minJoin) {
      out[id] = app;
      continue;
    }
    const displayName = app.name === "The Network" ? app.name : app.domain;
    out[id] = {
      ...app,
      minJoinAge: minJoin,
      brand: {
        ...app.brand,
        underAge: `Thanks for your interest in ${displayName}. You need to be at least ${minJoin} to join, so we can't sign you up.`,
        underAgeEs: `Gracias por tu interés en ${displayName}. Necesitas tener al menos ${minJoin} años para unirte, así que no podemos registrarte. (You need to be at least ${minJoin} to join ${displayName}.)`,
      },
    };
  }
  return out;
}

/**
 * STOP, START, HELP and "leave <app>" have one owner: this service, inside the signed turn
 * (POST /internal/turn) or the legacy webhook. The handled turn reports the change as `consent`, and the
 * Eliza gateway mirrors it into its send-time fence. STOP_HELP_OWNER and POST /consent/gateway are
 * retired (the upstream gateway never called that route); a value left in the environment is ignored.
 */
export const RETIRED_ENV = ["STOP_HELP_OWNER", "STOP_HELP_GATEWAY_SECRET"] as const;
class AgentStandingRefused extends Error {
  constructor(readonly reason: "texts_off" | "not_member" | "adults_only" | "unknown_ref" | "posting" | "closed") { super(`agent_standing_${reason}`); }
}
class AgentStandingUnchanged extends Error {}

/**
 * The turn secret (SERVICE_TURN_SECRET) is checked at start: the turn path is on when the secret is set
 * or the Cloud channel is asked for, and then the secret must have at least SVC_MIN_SECRET characters.
 * Returns the problem, or undefined.
 */
export function turnSecretProblem(env: Record<string, string | undefined> = process.env): string | undefined {
  const secret = env.SERVICE_TURN_SECRET;
  const on = !!secret || env.NETWORK_CHANNEL === "eliza_cloud" || env.NETWORK_ROUTE_AUTHORITY_POLICY !== undefined;
  if (!on) return undefined;
  if (!secret || secret.length < SVC_MIN_SECRET) return `SERVICE_TURN_SECRET must have at least ${SVC_MIN_SECRET} characters when the turn path is on`;
  return undefined;
}
/** The tables the service needs (pnpm run db:migrate). */
const REQUIRED_TABLES = [
  ...["members", "channel_identities", "facets", "intents", "presence", "edges", "messages", "events", "matching_runs", "staff_audit", "network_state", "opportunities", "review_items", "requests", "bounded_home_help", "bounded_home_help_consent", "bounded_home_help_venue", "monthly_gatherings", "monthly_gathering_rsvps", "monthly_gathering_invitation_reviews", "monthly_gathering_invitees", "monthly_gathering_grouping_reviews", "monthly_gathering_group_members", "monthly_gathering_attendance", "monthly_gathering_followup_choices", "employer_email_verifications", "review_judgments", "review_judge_requests", "review_judge_reservations", "venue_visits", "venue_rejections", "meetup_arrivals"].map(t => `network.${t}`),
  ...["apps", "cities", "networks", "people", "phone_identities", "memberships", "consent_events", "person_blocks", "staff_safety_holds", "report_safety_carryovers", "age_check_carryovers", "app_lines", "share_grants", "eliza_notices", "member_invitations", "member_invitation_reviews", "expected_member_invitations", "expected_invitation_contacts", "outbound_recipient_window", "seed_invitation_batches", "seed_invitations", "seed_invitation_attributions", "profile_fact_edit_drafts", "calendar_invites", "venues", "venue_api_cache", "venue_concurrent_holds", "matchmaker_personas", "external_events", "external_event_rsvps", "external_prospects", "external_prospect_suppressions", "external_sourcing_tickets"].map(t => `platform.${t}`),
];
/** The dev-only key for keyed phone hashes (the platform's own default). Production needs PLATFORM_HASH_KEY. */
const DEV_HASH_KEY = "dev-only-platform-hash-key";
/** Proactive messages one person gets a day, across every app (PRD 40.3). */
// spec/outreachPolicy.md, "The default daily proactive limit is three across all apps"
export const PERSON_DAILY_CAP = personDailyCap;
/** A pending text flow (a join, "what are you looking for?", a SHARE offer) is forgotten after a day. */
const PENDING_MS = DAY;
/** The Network's question after a join with no keyword (single-thread conversational opt-in). */
export const LOOKING_FOR_ASK =
  "What are you open to — friends, dating, work, or a mix? Everything happens right here in this thread. Reply with what you'd like to opt into (or say skip to keep it open and chat).";
export const LOOKING_FOR_ASK_MINOR =
  "Since you're under 18, I can help you find friends and local activities right here in this thread. Reply FRIENDSHIP to start. Or say skip to keep it open and chat.";
export const lookingForAsk = (age: number | undefined) => (canBeMatched(age) ? LOOKING_FOR_ASK : LOOKING_FOR_ASK_MINOR);
const LANE_LABEL: Record<AppId, string> = {
  ntwrk: "The Network",
  friendship: "friends",
  love: "dating",
  career: "work",
};
const listLanes = (apps: AppInfo[]) => {
  const names = apps.map(a => LANE_LABEL[a.id] ?? a.name);
  if (names.length <= 1) return names[0] ?? "The Network";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
};
const QA_CITY_LABEL: Readonly<Record<string, string>> = {
  nyc: "New York",
  sf: "the Bay Area",
  la: "Los Angeles",
  chicago: "Chicago",
  miami: "Miami",
};
const WAITLIST_CITY_LABEL: Readonly<Record<string, string>> = {
  nyc: "NYC",
  sf: "SF/Bay Area",
  la: "LA",
  chicago: "Chicago",
  miami: "Miami",
};
const formatCityLabels = (cities: readonly string[]): string => {
  const labels = cities.map(c => WAITLIST_CITY_LABEL[c] ?? QA_CITY_LABEL[c] ?? c);
  if (labels.length <= 1) return labels[0] ?? "";
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
};
const SELF_AVOIDANCE_DISPLAY_TAGS = new Set([
  "lifestyle:no_smoking",
  "lifestyle:no_420",
  "lifestyle:no_drugs",
  "pet:no_pets",
  "pet:cat_allergy",
  "pet:dog_allergy",
  "pet:pet_allergy",
]);

export function formatWaitlistLaunchBit(liveCities: readonly City[]): string {
  const allLabels = formatCityLabels(CONVERSATION_CITIES);
  if (liveCities.length === 0) {
    return `our initial launch cities are ${allLabels}, and we're building pools quietly right now`;
  }
  const uniqueLive = CONVERSATION_CITIES.filter(c => liveCities.includes(c));
  if (uniqueLive.length >= CONVERSATION_CITIES.length) {
    return `live matching is currently in ${allLabels}`;
  }
  return `live matching is currently in ${formatCityLabels(uniqueLive)}, while we build pools quietly in our other launch cities`;
}
const SKEPTICAL_JOIN_RE = /\b(?:who is this|who are you|what is this|is this (?:a )?(?:scam|spam|bot|legit|real)|why do you need (?:my )?(?:age|birthday|dob|name)|what do you do with my (?:data|info|number)|how did you get my number|are you (?:a )?(?:bot|ai|real))\b/i;

const SKEPTICAL_JOIN_PRIVACY_REPLY = "I'm Eliza, an AI matchmaker for real-world introductions—your details stay private, nothing is posted publicly, and you can text STOP anytime. If you'd like to join, reply with your first name, year born, and zip code (or city).";

const HYPHENATED_FREE_COMPOUND_RE = /\b[a-z]+-free\b|\b(?:alcohol|smoke|gluten|drama|kid|pet|sugar|caffeine|dairy|nut|meat|drug|child|step|stress|guilt|hands)\s+free\b/gi;
const NON_PRICE_FREE_PHRASE_RE = /\b(?:feel\s+free|free\s+(?:time|on|this|next|most|some|evenings?|weekends?|weekdays?|mornings?|afternoons?|nights?|to\s+(?:chat|meet|grab|hang|talk)))\b/gi;
const PRE_JOIN_PRICE_RE = /(?:^\s*free\s*\??\s*$|\b(?:is\s+(?:it|this|joining|the\s+network)\s+free|(?:actually|totally|really|completely|for)\s+free|how\s+much(?:\s+does\s+(?:it|this)\s+cost|\s+is\s+(?:it|this))?|cost|costs|pricing|price|prices|pay(?:ing)?(?:\s+for|\s+to)?|charge|charges|paid|subscription|subscribe|membership\s+fee|fees?|money)\b|\$)/i;
const PRE_JOIN_CITIES_RE = /\b(?:which cities|what cities|what city|cities|where (?:are you|is this|do you|is it)|locations?|available in)\b/i;
const PROFILE_DRAFT_BIO_HINT_RE = /\b(?:i'?m\s+[a-z]+,\s+|based\s+in\b|living\s+in\b|looking\s+for\s+(?:friends?|dating|work|connections?|people)\b|i'?m\s+into\b|i\s+(?:love|enjoy|appreciate|prefer)\b|deal[\s-]?breakers?\b|not\s+interested\s+in\b|rather\s+avoid\b|allergic\s+to\b)/i;
const PRE_JOIN_FORBIDDEN_DOMAINS_RE = /\b(?:slop\.date|peon\.biz|friends\.help)\b/i;

export function isPreJoinPriceQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 140) return false;
  const sentenceCount = trimmed.split(/[.!]\s+(?=[A-Za-z0-9])/).filter(Boolean).length;
  if (sentenceCount >= 2 && PROFILE_DRAFT_BIO_HINT_RE.test(trimmed)) return false;
  if (sentenceCount >= 3) return false;
  const cleaned = trimmed
    .replace(HYPHENATED_FREE_COMPOUND_RE, " ")
    .replace(NON_PRICE_FREE_PHRASE_RE, " ");
  return PRE_JOIN_PRICE_RE.test(cleaned);
}

function isPreJoinCitiesQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 140) return false;
  const sentenceCount = trimmed.split(/[.!]\s+(?=[A-Za-z0-9])/).filter(Boolean).length;
  if (sentenceCount >= 2 && PROFILE_DRAFT_BIO_HINT_RE.test(trimmed)) return false;
  if (sentenceCount >= 3) return false;
  return PRE_JOIN_CITIES_RE.test(trimmed);
}

function looksLikeBareProfileDraft(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 48 || /[?？]\s*$/.test(trimmed)) return false;
  if (!PROFILE_DRAFT_BIO_HINT_RE.test(trimmed)) return false;
  const sentenceCount = trimmed.split(/[.!\n]\s+(?=[A-Za-z0-9])/).filter(Boolean).length;
  return sentenceCount >= 2 || trimmed.length >= 85;
}

const ALL_LAUNCH_CITIES_HOME_ASK = "Tell me your zip code or city (New York, San Francisco / Bay Area, Los Angeles, Chicago, or Miami), along with your first name and year born.";
export const enrolledText = (apps: AppInfo[], allowConnect = true) => {
  const lanes = listLanes(apps);
  if (!allowConnect) {
    return `You're set for ${lanes} right here. Everything stays private, and you can text me anytime about what you're into or local ideas.`;
  }
  return `You're set for ${lanes} right here. I'll ping you when I spot someone worth your time — both sides say yes first, so nobody sees your info without your ok. Text "add tag climbing" to share an interest with your groups, or add context at https://ntwrk.party/connect.`;
};
/** Safety on every app (safety@* or admin@*): what a hold on other apps and a ban need. */
const crossAppSafety = (u: StaffUser) => hasEverywhere(u, "safety") || hasEverywhere(u, "admin");
/** Staff review actions the API takes, and the reason codes (PRD 32.8 and the per-app lists). */
const DECISIONS = new Set(["approve", "reject", "edit", "reroll"]);
/** A reviewer's time on one item is clamped to an hour (audit observatory-10). */
const MAX_REVIEW_SECONDS = 3600;

/** One network the service runs: platform.networks.id ('<app>:<city>') and whether matching may run. */
export interface NetworkSpec { id: string; matchingEnabled?: boolean }

export interface ServiceOptions {
  /** Optional trusted source-consent check; imports and promotions default to denied. */
  profileSuggestionIdentity?: SuggestionIdentityResolver;
  /** Test or host transport for the separately configured calendar authority. */
  calendarFreeBusyFetch?: typeof fetch;
  /** Test or host transport for connected-source OAuth calls (Eliza Cloud Google vault). */
  connectedSourcesFetch?: typeof fetch;
  /** Optional fetch override for Stripe Identity API session creation (tests). */
  stripeIdentityFetch?: typeof fetch;
  profileSuggestionAuthorization?: SuggestionAuthorization;
  profileSuggestionRevokedOwner?: SuggestionRevokedOwnerResolver;
  profileSuggestionWithdrawalOwner?: SuggestionWithdrawalOwnerResolver;
  /** Postgres with the `network` and `platform` schemas (a login that can read and write them). */
  url: string;
  /** The networks to run (platform.networks rows; NetworkService.fromDatabase reads them). Default: one, `id`. */
  networks?: NetworkSpec[];
  /** One network when `networks` is not given (default "ntwrk:nyc"; a legacy id "nyc" is "ntwrk:nyc"). */
  id?: string;
  /** App policy (platform.apps rows). Default: the registry in packages/platform apps.ts. */
  apps?: Record<AppId, AppInfo>;
  clock?: Clock;
  /** Default: DryRunAdapter per network. A function is called once per network. */
  adapter?: ChannelAdapter | ((net: NetworkRuntime["net"], rt: NetworkRuntime) => ChannelAdapter);
  /** Names this instance in pg_stat_activity (the lock holder in /health). */
  instance?: string;
  network?: Omit<NetworkOptions, "store" | "onEngineRun" | "app" | "engineLLM">;
  reviewJudge?: ReviewJudge | null;
  engineJudge?: LLM | null;
  /** Optional conversational LLM used for pre-signup Turn 2+ follow-ups ("huh?", "is it free?", etc.). Defaults to recommenderLLM in staging/prod. */
  preJoinLlm?: LLM | null;
  trajectoryWriter?: BufferedTrajectoryWriter | null;
  /** Staff tokens: "admin:<t>,reviewer@love:<t>,..." (NETWORK_SERVICE_TOKENS). A role with no app is for every app. Without them every staff route answers 401. */
  tokens?: string;
  /**
   * The admin console's own token (NETWORK_SERVICE_CONSOLE_TOKEN; also one of `tokens`). Only a request
   * with it may name the signed-in person in X-Network-Staff-Id; that person is then the reviewer of
   * record in the audit and the review. The header from any other token is ignored.
   */
  consoleToken?: string;
  /** The shared line's webhook secret (BLOOIO_WEBHOOK_SECRET). Without it /webhooks/blooio answers 503. */
  webhookSecret?: string;
  /** One app's line: /webhooks/blooio/<app> with <APP>_BLOOIO_WEBHOOK_SECRET. Without a secret that path answers 503. */
  webhookSecrets?: Partial<Record<AppId, string>>;
  /** Luma external event webhook signing secret (LUMA_WEBHOOK_SECRET). Without it /webhooks/luma answers 503. */
  lumaWebhookSecret?: string;
  lumaGuestFetch?: typeof fetch;
  /** network.staff_audit sink. Default: PgAudit on `auditUrl` or `url`. */
  audit?: AuditSink;
  auditUrl?: string;
  /** People, phones, memberships and consent. Default: PgPeopleStore on `url`. */
  people?: PeopleStore;
  /** Proactive messages a person gets a day across all apps (default 3; 0 turns the cap off). */
  personDailyCap?: number;
  /** Options for the public API (publicFetch). OTP defaults to OTP_PROVIDER (dev console outside production). */
  publicApi?: Partial<Pick<PublicApiOptions, "otp" | "turnstile" | "hostMap" | "trustForwardedHost" | "minStartMs" | "minVerifyMs" | "otpLimits" | "demo" | "ipOf" | "cloudAuthFetch" | "cloudValidationTtlMs">>;
  env?: Env;
  /** Photo storage (platform photos.ts). Default: PHOTO_STORAGE from the environment; null turns photos off. */
  photoStorage?: PhotoStorage | null;
  relayClassifier?: RelayClassifierHook;
  /** The appearance rater (server.ts: makeClefRaterFromEnv behind withRetry). Undefined: ratings are off; photos still work. */
  photoRater?: PhotoRater;
  photoScreen?: PhotoScreen;
  /** Fetch one attachment of a photo sent by text (default: https only, capped; photoIntake.ts). The simulation passes a fake. */
  fetchMedia?: PhotoIntakeDeps["fetchMedia"];
  /** The origin staff photo links use (PHOTO_VIEW_BASE_URL). Default: https://<the app's domain>, which the site router forwards to /api/*. */
  photoBaseUrl?: string;
  /**
   * Networks whose stored matching switch starts ON when no state is stored yet (dev only; refused
   * outside PLATFORM_ENV=dev). Production starts every network off: an admin turns it on in the console.
   */
  devMatching?: string[];
  /**
   * The single inbox (packages/notify; entry-flows doc 5). Default: PgNotifyStore on `url` (schema
   * `notify`, migration 9002). false turns it off. Every member-facing send that went out is recorded
   * (already delivered, never texted again); assistants read it through the MCP get_updates tool.
   */
  notify?: NotifyStore | false;
  /** Append signed first-party /cal/<token>.ics links to booked reveals (default false unless NETWORK_CALENDAR_REVEAL_LINKS=1). */
  calendarLinks?: boolean;
  venueProvider?: CompositeVenueProvider | null;
  venueProviderFetch?: typeof fetch;
  workEmailTransport?: WorkEmailTransport | null;
  videoMeetingTransport?: VideoMeetingTransport | null;
  workCommsFetch?: typeof fetch;
  externalEventFetch?: typeof fetch;
  onSupplyGap?: (signal: SupplyGapPocketSignal) => Promise<void> | void;
  fallback?: ExternalFallbackOrchestrator;
  externalMatchmakerRunner?: ExternalMatchmakerRunner;
  externalMatchmakerFetch?: typeof fetch;
  /** Optional explicit vouching mode override (`off | soft_priority_vouch | two_tier_vouch_or_verify | strict_vouch_only`). Defaults to `NETWORK_VOUCHING_MODE` env (`off` when unset). */
  vouchingMode?: NetworkVouchingModeSetting;
  log?: (line: string) => void;
}

export interface RunNetworkExternalMatchmakerTickOptions
  extends Omit<ExternalMatchmakerTickOptions, "requests"> {
  /** Optional explicit sparse member sourcing requests; if omitted, auto-discovers open `member_sparse` tickets & sparse adult members across active runtimes. */
  readonly requests?: readonly SparseMemberSourcingRequest[];
  /** Optional filter by app IDs during auto-discovery. */
  readonly appIds?: readonly AppId[];
  /** Optional filter by cities during auto-discovery. */
  readonly cities?: readonly City[];
}

/** Member-facing Network sends that become inbox items (meta.type of ConsentNetwork.send). */

export type InboundOutcome =
  | "open" | "handled" | "duplicate" | "unknown_sender" | "ignored" | "ignored_group" | "status" | "reaction" | "safety"
  | "membership_status" | "invite_only" | "join_asked" | "joined" | "under_age" | "stopped" | "left" | "no_network" | "held" | "standing_intents" | "travel_presence" | "solo_events" | "exchange" | "external_fallback" | "member_tags" | "phone_change_link" | "photo_delete" | "photo_add" | AtomicReplyReason;

const SIGNED_COMMAND_REPLIES: ReadonlySet<InboundOutcome> = new Set<InboundOutcome>([
  "participation_controls", "travel_presence", "solo_events", "profile_fact_edit", "calendar_invite", "standing_intents", "member_tags", "exchange", "gathering_rsvp", "inbox_updates", "career_candidate_search", "bounded_home_help", "member_invitation_delivery", "phone_change_link", "photo_delete", "photo_add", "member_vouch",
]);

interface SharedReportChoiceOwner { app: AppId; personId: string; memberId: MemberId; choice: PendingReportChoice }
type SharedReportReply = SharedReportChoiceOwner | "ambiguous";
/** An offer to turn on one more app for a member. */
interface LaneOffer { app: AppId; firstName: string; age: number; homeCity?: City; draft?: string; at: number }
interface Route { app: AppId; shared: boolean; requested?: true; reportReply?: SharedReportReply }

const lower = (s: string) => s.normalize("NFKC").toLowerCase();
const LINE_COMMAND: Record<Keyword | "none", LineCommand> = { none: "LineNoCommand", stop: "LineStop", stop_all: "LineStop", help: "LineHelp", start: "LineStart" };
/** Words that are never a first name in a join answer. */
const NOT_NAMES = new Set(["hi", "hey", "hello", "yo", "sup", "im", "i'm", "i", "am", "my", "name", "names", "name's", "is", "and", "age", "aged", "years", "year", "old", "yrs", "y", "o",
  "join", "start", "please", "pls", "the", "a", "in", "at", "from", "near", "live", "here", "there", "yes", "yeah", "no", "ok", "okay", "sure", "thanks", "thank", "you", "it's", "its",
  "this", "that", "what", "who", "so", "me", "call", "it", "network", "turning", "just", "turned", "born", "zip", "zipcode", "code", "postal",
  "um", "uh", "hmm", "go", "by", "hola", "llamo", "soy", "buenas", "buenos", "dias", "días", "mi", "nombre", "es", "well", "actually", "basically", "oh", "ah", "ya", "yep", "yup", "nope", "nah"]);

/** Words that may stand next to a bare number in a join answer ("Hi, I'm Sam, 29"). Any other word makes the number not an age. */
const JOIN_FILLER = new Set(["hi", "hey", "hello", "yo", "im", "i'm", "i", "am", "my", "name", "names", "name's", "is", "and", "age", "aged", "years", "year", "old", "yrs", "y", "o",
  "it's", "its", "call", "me", "just", "turned", "turning", "born", "zip", "zipcode", "code", "postal", "join", "please", "pls",
  "um", "uh", "yeah", "go", "by", "hola", "llamo", "soy", "mi", "nombre", "es"]);

const ZIP_CENTROID_BY_CODE = new Map(ZIPS.map(z => [z.zip, z]));

const METRO_SUBURBS: Record<string, { city: City; neighborhood: string }> = {
  napa: { city: "sf", neighborhood: "Napa" },
  "napa valley": { city: "sf", neighborhood: "Napa" },
  sonoma: { city: "sf", neighborhood: "Sonoma" },
  marin: { city: "sf", neighborhood: "Marin" },
  oakland: { city: "sf", neighborhood: "Oakland" },
  berkeley: { city: "sf", neighborhood: "Berkeley" },
  "palo alto": { city: "sf", neighborhood: "Palo Alto" },
  "mountain view": { city: "sf", neighborhood: "Mountain View" },
  "san jose": { city: "sf", neighborhood: "San Jose" },
  "san mateo": { city: "sf", neighborhood: "San Mateo" },
  "redwood city": { city: "sf", neighborhood: "Redwood City" },
  "santa monica": { city: "la", neighborhood: "Santa Monica" },
  pasadena: { city: "la", neighborhood: "Pasadena" },
  burbank: { city: "la", neighborhood: "Burbank" },
  "beverly hills": { city: "la", neighborhood: "Beverly Hills" },
  "culver city": { city: "la", neighborhood: "Culver City" },
  venice: { city: "la", neighborhood: "Venice" },
  "west hollywood": { city: "la", neighborhood: "West Hollywood" },
  hoboken: { city: "nyc", neighborhood: "Hoboken" },
  "jersey city": { city: "nyc", neighborhood: "Jersey City" },
  brooklyn: { city: "nyc", neighborhood: "Brooklyn" },
  manhattan: { city: "nyc", neighborhood: "Manhattan" },
  queens: { city: "nyc", neighborhood: "Queens" },
  bronx: { city: "nyc", neighborhood: "Bronx" },
  "miami beach": { city: "miami", neighborhood: "Miami Beach" },
  "coral gables": { city: "miami", neighborhood: "Coral Gables" },
  "fort lauderdale": { city: "miami", neighborhood: "Fort Lauderdale" },
  evanston: { city: "chicago", neighborhood: "Evanston" },
};

export function zipHomeOf(raw: string): { city: City; neighborhood?: string; zip: string } | undefined {
  const m = /^\s*(?:zip(?:\s*code)?\s*[:#-]?\s*)?(\d{5})(?:-\d{4})?\s*$/i.exec(raw.normalize("NFKC"));
  if (!m) return undefined;
  const zip = m[1]!;
  const exact = ZIP_CENTROID_BY_CODE.get(zip);
  if (exact && LAUNCH_CITIES.includes(exact.market)) {
    return { city: exact.market, ...(exact.area && exact.area !== zip ? { neighborhood: exact.area } : {}), zip };
  }
  const p3 = Number(zip.slice(0, 3));
  if ((p3 >= 100 && p3 <= 104) || (p3 >= 110 && p3 <= 114) || p3 === 116 || (p3 >= 70 && p3 <= 73)) return { city: "nyc", zip };
  if (p3 >= 940 && p3 <= 949) return { city: "sf", zip };
  if ((p3 >= 900 && p3 <= 918) || (p3 >= 926 && p3 <= 928)) return { city: "la", zip };
  if (p3 >= 600 && p3 <= 608) return { city: "chicago", zip };
  if (p3 >= 330 && p3 <= 334) return { city: "miami", zip };
  return undefined;
}

function metroHomeOf(raw: string): { city: City; neighborhood?: string } | undefined {
  const norm = raw.normalize("NFKC").trim().replace(/[.!?]+$/, "").trim();
  if (!norm) return undefined;
  const direct = homeCityOf(norm);
  if (direct) return { city: direct };
  const strippedState = norm.replace(/,\s*(?:ny|new york|ca|california|il|illinois|fl|florida|nj|new jersey)$/i, "").trim();
  const strippedCity = homeCityOf(strippedState);
  if (strippedCity) return { city: strippedCity };
  const key = strippedState.toLowerCase().replace(/\s+/g, " ");
  const suburb = Object.hasOwn(METRO_SUBURBS, key) ? METRO_SUBURBS[key] : undefined;
  return suburb ? { ...suburb } : undefined;
}

const JOIN_ZIP_TOKEN_RX = /(?:^|[\s,.;:(])(?:zip(?:\s*code)?\s*[:#-]?\s*)?(\d{5})(?:-\d{4})?(?=$|[\s,.;:!)])/gi;
const JOIN_BIRTH_YEAR_RX = /(?<![\w/.-])(?:(born(?:\s+in)?)\s+)?((?:19[2-9]\d|20[0-2]\d))(?![\w/-]|\.\d)/gi;
const NON_BIRTH_YEAR_CONTEXT_RX = /\b(?:moved(?:\s+here)?(?:\s+in)?|since|graduated(?:\s+in)?|class\s+of|started(?:\s+in)?|living\s+here\s+since)\s*$/i;
const TRAILING_KNOWN_CITY_RX = /\s+(new york city|new york|san francisco|los angeles|bay area|south florida|chicago|miami|brooklyn|manhattan|queens|oakland|berkeley|napa|nyc|sf|la|chi)[.!?]?\s*$/i;

function birthYearIn(text: string, dayKey: number): { year?: number; worstAge?: number; bestAge?: number; rest: string } {
  const currentYear = Math.floor(dayKey / 10000);
  const hits: { year: number; raw: string; index: number }[] = [];
  for (const m of text.matchAll(JOIN_BIRTH_YEAR_RX)) {
    const year = Number(m[2]);
    if (year < 1920 || year > currentYear) continue;
    const before = text.slice(Math.max(0, (m.index ?? 0) - 32), m.index ?? 0);
    if (!m[1] && NON_BIRTH_YEAR_CONTEXT_RX.test(before)) continue;
    hits.push({ year, raw: m[0], index: m.index ?? 0 });
  }
  const uniqueYears = new Set(hits.map(h => h.year));
  if (uniqueYears.size !== 1) return { rest: text };
  const hit = hits[0]!;
  const worstAge = ageOnDay(hit.year * 10000 + 1231, dayKey);
  const bestAge = ageOnDay(hit.year * 10000 + 101, dayKey);
  if (bestAge <= 0 || worstAge >= 120) return { rest: text };
  const rest = `${text.slice(0, hit.index)} ${text.slice(hit.index + hit.raw.length)}`.replace(/\s+/g, " ").trim();
  return { year: hit.year, worstAge, bestAge, rest };
}

export function googleConnectionCommand(text: string): "status" | "connect" | "disconnect" | undefined {
  const t = text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/u, "");
  if (!t || t.length > 140) return undefined;
  if (/^(?:please\s+)?(?:disconnect|unlink|remove|revoke)\s+(?:my\s+)?(?:google|gmail|google\s+calendar|calendar)(?:\s+(?:account|connection|sync))?$/u.test(t)) {
    return "disconnect";
  }
  if (/^(?:(?:please\s+|can\s+you\s+|could\s+you\s+|how\s+(?:do\s+i|to)\s+|i\s+want\s+to\s+|let\s+me\s+)?(?:connect|re-?connect|link|sync)\s+(?:my\s+)?(?:google|gmail|google\s+calendar|calendar)(?:\s+(?:account|and\s+calendar|&\s+calendar))?|connect)$/u.test(t)) {
    return "connect";
  }
  if (
    /^(?:is|are)\s+(?:my\s+)?(?:google|gmail|google\s+calendar|calendar)(?:\s+(?:account|and\s+calendar|&\s+calendar))?\s+(?:connected|linked|synced|working|on|active|set\s+up)$/u.test(t)
    || /^(?:did|have)\s+(?:my\s+)?(?:google|gmail|calendar)\s+(?:connect|link|sync)(?:ed)?$/u.test(t)
    || /^(?:check|show|what'?s|whats)\s+(?:my\s+)?(?:google|gmail|calendar)\s*(?:connection|status|sync)?$/u.test(t)
    || /^(?:google|gmail|calendar)\s+(?:connection|status)$/u.test(t)
  ) {
    return "status";
  }
  return undefined;
}

const TWO_DIGIT_DATE_RX = /(?<![\w/.-])(\d{1,2})[/-](\d{1,2})[/-](\d{2})(?![\w/-]|\.\d)/g;

function pendingBirthChoice(p: PendingText | undefined, dayKey: number): UnclearBirthDate | undefined {
  if (!p || p.age !== null || p.birthDate == null) return undefined;
  const year = Math.floor(p.birthDate / 10000);
  const month = Math.floor(p.birthDate / 100) % 100;
  const day = p.birthDate % 100;
  return unclearBirthDateAnswer(`${month}/${day}/${year}`, dayKey);
}

function twoDigitBirthDateIn(text: string, dayKey: number): { birthDate?: number; birthAge?: number; unclear?: UnclearBirthDate; rest: string } {
  const matches = [...text.matchAll(TWO_DIGIT_DATE_RX)];
  if (matches.length !== 1) return { rest: text };
  const m = matches[0]!;
  const first = Number(m[1]), second = Number(m[2]), yy = Number(m[3]);
  const currentYear = Math.floor(dayKey / 10000);
  // Only accept unambiguous 19xx two-digit years (e.g. 05/12/92 -> 1992).
  // Two-digit years <= currentYY (e.g. 3/15/10) are ambiguous between 19xx and 20xx/minors and require a 4-digit year.
  if (yy <= currentYear % 100) return { rest: text };
  const year = 1900 + yy;
  const expanded = first > 12 ? `${second}/${first}/${year}` : `${first}/${second}/${year}`;
  return birthDateIn(text.replace(TWO_DIGIT_DATE_RX, expanded), dayKey);
}

const formatJoinName = (word: string) =>
  word.split("-").map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join("-");

const isJoinNameToken = (word: string, appWords: readonly string[]): boolean => {
  if (!/^\p{L}[\p{L}'-]{0,29}$/u.test(word) || word.includes("--")) return false;
  const lw = lower(word);
  if (NOT_NAMES.has(lw) || appWords.includes(lw)) return false;
  if (word.includes("-")) {
    const parts = word.split("-");
    if (parts.some(p => !/^\p{L}[\p{L}']*$/u.test(p))) return false;
    if (parts.every(p => NOT_NAMES.has(lower(p)) || appWords.includes(lower(p)))) return false;
  }
  return true;
};

const joinMembershipOf = (state: Membership["state"] | undefined): JoinMembership =>
  state === undefined ? "NoMembership" : state === "removed" ? "RemovedMembership" : state === "invited" ? "InvitedMembership" : "LiveMembership";

const bareJoinAge = (text: string, appWords: readonly string[]): number | undefined => {
  const nums = [...text.matchAll(/(?:^|[\s,.;:(])(\d{1,3})(?=$|[\s,.;:!)])/g)];
  const others = text.replace(/\d+/g, " ").replace(/[^\p{L}' -]+/gu, " ").split(/\s+/).map(w => w.replace(/^-+|-+$/g, "")).filter(Boolean).map(lower)
    .filter(w => !JOIN_FILLER.has(w) && !appWords.includes(w));
  return nums.length === 1 && others.length <= 1 && !/\d[^\d\s,.;:!)]|[^\d\s,.;:(]\d/.test(text) ? Number(nums[0]![1]) : undefined;
};

const joinSuffixKind = (segment: string, head: string, appWords: readonly string[], dayKey: number): "home" | "filler" | undefined => {
  const words = segment.split(/\s+/).filter(Boolean).map(lower);
  const headAge = agesStated(head).age ?? ageAnswer(head) ?? bareJoinAge(head, appWords) ?? birthYearIn(head, dayKey).worstAge;
  if (/\d/.test(segment) || words.length === 0 || !words.every(w => /^\p{L}[\p{L}'.-]*$/u.test(w)) || headAge === undefined) return undefined;
  if (words.every(w => NOT_NAMES.has(w) || JOIN_FILLER.has(w) || appWords.includes(w))) return "filler";
  return ageAnswer(head) === undefined ? "home" : undefined;
};

/**
 * A join answer by text: an age ("29", "I'm 29", "Sam, 29") and, when `nameOk`, a first name. The
 * name is the first word that is not a filler word or the name of an app. A bare number is an age
 * only in a short answer: one name at most, and filler words ("Sam, 29", "Kim 16"). In a sentence
 * ("Sounds good, 7 works for me") it is not an age.
 */
export function parseJoinText(text: string, appWords: readonly string[], nameOk: boolean, dayKey: number): { age?: number; birthDate?: number; unclearDate?: UnclearBirthDate; ageConflict?: boolean; needsExactBirthday?: boolean; name?: string; homeCity?: CityId; zip?: string; neighborhood?: string; invalidHome?: boolean; requestedLocation?: string } {
  const normalized = extractSmsAttribution(text).cleanedText.normalize("NFKC").trim();
  const baseFound = birthDateIn(normalized, dayKey);
  const twoDigit = baseFound.birthDate === undefined && !baseFound.unclear ? twoDigitBirthDateIn(baseFound.rest, dayKey) : undefined;
  const found = twoDigit && (twoDigit.birthDate !== undefined || twoDigit.unclear !== undefined) ? twoDigit : baseFound;
  let t = found.rest;
  // Extract 5-digit US ZIP codes first so ZIPs never collide with ages or birth years.
  const zipMatches = [...t.matchAll(JOIN_ZIP_TOKEN_RX)];
  const zipCities: (City | undefined)[] = [];
  let matchedZip: string | undefined;
  let matchedNeighborhood: string | undefined;
  let unknownZip: string | undefined;
  if (zipMatches.length > 0) {
    for (const zm of zipMatches) {
      const resolved = zipHomeOf(zm[1]!);
      if (resolved) {
        zipCities.push(resolved.city);
        matchedZip ??= resolved.zip;
        matchedNeighborhood ??= resolved.neighborhood;
      } else {
        zipCities.push(undefined);
        unknownZip ??= zm[1]!;
      }
    }
    t = t.replace(JOIN_ZIP_TOKEN_RX, " ").replace(/\s+/g, " ").trim();
  }
  const homes = [...t.matchAll(/(?:\b(?:my home(?: city)?(?: is| in|:)?|i live in|i am based in|i'm based in)|(?:^|[.!?;,]\s*)(?:home(?: city)?(?: is| in|:)?|based in))\s+([^.!?;,\n]+)/gi)];
  let nameText = homes.reduce((text, m) => text.replace(m[0], " "), t)
    .replace(/\s*[,;]\s*(?:thanks|thank you|please)[.!?]*$/i, "");
  // A reply such as "Ari, 29, San Francisco" or "Ryan, 1980, Napa, CA" explicitly names a home too.
  // Remove only a known, delimited city before the conservative bare-age/year checks.
  const cityStateSuffix = /[,;]\s*([^,;.!?\n]+,\s*[a-z]{2})[.!?]?\s*$/i.exec(nameText);
  const cityStateHome = cityStateSuffix ? metroHomeOf(cityStateSuffix[1]!) : undefined;
  const suffix = cityStateHome ? undefined : /[,;]\s*([^,;.!?\n]+)[.!?]?\s*$/.exec(nameText);
  const suffixHome = cityStateHome ?? (suffix ? metroHomeOf(suffix[1]!) : undefined);
  const suffixCity = suffixHome?.city;
  if (suffixHome?.neighborhood && !matchedNeighborhood) matchedNeighborhood = suffixHome.neighborhood;
  const head = cityStateHome ? nameText.slice(0, cityStateSuffix!.index) : suffix ? nameText.slice(0, suffix.index) : nameText;
  const suffixKind = suffix && !suffixCity ? joinSuffixKind(suffix[1]!, head, appWords, dayKey) : undefined;
  const unknownSuffixHome = suffixKind === "home" || (!!cityStateSuffix && !cityStateHome && !/\d/.test(cityStateSuffix[1]!));
  if (suffixCity || suffixKind || (cityStateSuffix && unknownSuffixHome)) nameText = head;
  // Also accept a trailing space-separated known city alias ("Maya 1998 NYC", "Odi 1996 SF").
  let trailingCity: City | undefined;
  if (!suffixCity && !homes.length && !zipCities.length) {
    const trailing = TRAILING_KNOWN_CITY_RX.exec(nameText);
    if (trailing && nameText.slice(0, trailing.index).trim()) {
      const th = metroHomeOf(trailing[1]!);
      if (th) {
        trailingCity = th.city;
        if (th.neighborhood && !matchedNeighborhood) matchedNeighborhood = th.neighborhood;
        nameText = nameText.slice(0, trailing.index).trim();
      }
    }
  }
  const homeResolved = homes.map(m => metroHomeOf(m[1]!));
  for (const hr of homeResolved) if (hr?.neighborhood && !matchedNeighborhood) matchedNeighborhood = hr.neighborhood;
  const cities = [
    ...homeResolved.map(h => h?.city),
    ...zipCities,
    ...(suffixCity ? [suffixCity] : []),
    ...(trailingCity ? [trailingCity] : []),
    ...(unknownSuffixHome ? [undefined] : []),
  ];
  const invalidHome = cities.some(c => !c) || new Set(cities).size > 1;
  const knownCitiesCount = new Set(cities.filter((c): c is City => !!c)).size;
  const rawRequested = knownCitiesCount === 0 && invalidHome
    ? (cityStateSuffix?.[1] ?? (suffixKind === "home" ? suffix?.[1] : undefined) ?? homes.find((_, i) => !homeResolved[i])?.[1] ?? unknownZip)
    : undefined;
  const requestedLocation = rawRequested
    ? rawRequested
        // A following clause ("Austin and love hiking", "Berlin thanks") is not part
        // of the city; cutting only before a pronoun/verb keeps "Trinidad and Tobago"/"St. Louis".
        .replace(/\s+and\s+(?=(?:i\b|i'm\b|love\b|like\b|enjoy\b|hate\b|thanks\b|thank\b)).*$/i, "")
        .replace(/[\s,]+(?:thanks|thank you|please)[.!?]*$/i, "")
        .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "")
        .replace(/\+?\d[\d\s().-]{7,}\d/g, "")
        .replace(/[.!?]+$/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60) || undefined
    : undefined;
  // Birth year parsing (e.g. "Odi, 1996, 10012" or "Sam born 1998") when no full date was supplied.
  const yearFound = found.birthDate === undefined && !found.unclear ? birthYearIn(nameText, dayKey) : { rest: nameText };
  if (yearFound.year !== undefined) nameText = yearFound.rest;
  const stated = agesStated(nameText);
  const ageOnly = ageAnswer(nameText);
  let age = stated.age ?? ageOnly;
  if (age === undefined) age = bareJoinAge(nameText, appWords);
  if (age !== undefined && !(age > 0 && age < 120)) age = undefined;
  const otherNumber = /\d/.test(t);
  const typedAge = age;
  let yearAge: number | undefined;
  let yearConflict = false;
  let needsExactBirthday = false;
  if (yearFound.year !== undefined && yearFound.worstAge !== undefined && yearFound.bestAge !== undefined) {
    if (typedAge !== undefined) {
      if (typedAge >= yearFound.worstAge && typedAge <= yearFound.bestAge) {
        yearAge = yearFound.worstAge;
      } else {
        yearConflict = true;
      }
    } else if (yearFound.worstAge >= ADULT_AGE) {
      yearAge = yearFound.worstAge;
    } else if (yearFound.bestAge < ADULT_AGE) {
      yearAge = yearFound.worstAge;
    } else {
      // Exact 18th-birthday boundary year: fail closed and require month/day confirmation.
      needsExactBirthday = true;
    }
  }
  const dateFits = (years: number) => joinBirthDateKept(typedAge !== undefined, typedAge ?? 0, years, otherNumber);
  const birthKept = found.birthAge !== undefined && dateFits(found.birthAge);
  const choice = found.unclear;
  const askChoice = choice && [choice.monthFirstKey, choice.dayFirstKey].every(key => dateFits(ageOnDay(key, dayKey)));
  const typedKept = age !== undefined && !yearConflict && (found.unclear ? !canJoin(age) : joinTypedAgeKept(found.birthAge !== undefined, age, found.birthAge ?? 0));
  const birthDate = birthKept ? found.birthDate : undefined;
  age = yearConflict ? undefined : lowestAge(typedKept ? age : undefined, birthKept ? found.birthAge : yearAge);
  const clarification = age !== undefined ? {}
    : askChoice ? { unclearDate: choice }
    : needsExactBirthday ? { needsExactBirthday: true as const }
    : (typedAge !== undefined || yearConflict) ? { ageConflict: true as const } : {};
  const geo = {
    ...(cities[0] ? { homeCity: cities[0] } : {}),
    ...(matchedZip && !invalidHome ? { zip: matchedZip } : {}),
    ...(matchedNeighborhood && !invalidHome ? { neighborhood: matchedNeighborhood } : {}),
    ...(invalidHome ? { invalidHome: true } : {}),
    ...(requestedLocation ? { requestedLocation } : {}),
  };
  if (!nameOk && age === undefined) return { ...clarification, ...geo };
  const words = nameText.replace(/[^\p{L}' -]+/gu, " ").split(/\s+/).map(w => w.replace(/^-+|-+$/g, "")).filter(Boolean);
  const name = ageOnly === undefined ? words.find(w => isJoinNameToken(w, appWords)) : undefined;
  return { ...(age !== undefined ? { age } : {}), ...(birthDate !== undefined ? { birthDate } : {}), ...clarification, ...(name ? { name: formatJoinName(name) } : {}), ...geo };
}

function pendingJoinAnswer(text: string, appWords: readonly string[], dayKey: number, pending: PendingText | undefined): ReturnType<typeof parseJoinText> {
  const choice = pendingBirthChoice(pending, dayKey);
  if (!choice) return parseJoinText(text, appWords, !!pending, dayKey);
  const birthDate = birthChoiceAnswer(text, choice, dayKey);
  if (birthDate !== undefined) return { birthDate, age: ageOnDay(birthDate, dayKey) };
  return isBirthChoiceReply(text) ? { unclearDate: choice } : parseJoinText(text, appWords, true, dayKey);
}

const JOIN_NAME_COMMANDS = new Set(["cancel", "share", "unshare", "pause", "resume", "confirm", "decline", "block", "report", "leave", "delete", "quit", "unsubscribe", "settings", "menu"]);

const joinNameAnswer = (text: string, appWords: readonly string[], dayKey: number): boolean => {
  if (platformKeyword(text)) return false;
  const said = parseJoinText(text, appWords, true, dayKey);
  if (!said.name || JOIN_NAME_COMMANDS.has(lower(said.name)) || said.age !== undefined || said.birthDate !== undefined || said.unclearDate || said.invalidHome) return false;
  const name = lower(said.name);
  const words = text.normalize("NFKC").replace(/[^\p{L}' -]+/gu, " ").split(/\s+/).map(w => w.replace(/^-+|-+$/g, "")).filter(Boolean);
  return words.every(w => {
    const word = lower(w);
    return word === name || NOT_NAMES.has(word) || JOIN_FILLER.has(word) || appWords.includes(word);
  });
};

const PARTICIPATION_CATEGORY_SUFFIX_RE = /\b(?:suggestions|offers|matches|introductions|intros|stuff|ones|plans)\s*[.!?]*$/i;
const DOMAIN_COMMAND_PREFIX_RE = /^(?:(?:please|can\s+you|could\s+you|i\s+want\s+to|i'?d\s+like\s+to|i\s+would\s+like\s+to|let'?s)\s+)?(?:(disable|turn\s+off|switch\s+off|stop|pause|remove|opt\s+out(?:\s+of)?|leave|drop|deactivate|no\s+more)|enable|re-?enable|turn\s+on|switch\s+on|add|join|re-?join|opt\s+in(?:\s+to)?|activate|start|resume|also\s+match(?:\s+me)?(?:\s+for)?|match\s+me(?:\s+for)?|sign\s+me\s+up(?:\s+for)?|include|open\s+up(?:\s+to)?)\b/i;

const DOMAIN_COMMAND_ALIAS = `(?:my\\s+)?(?:${DOMAIN_ALIAS_PATTERNS.map(p => p.re.source).join("|")}|all\\s+(?:domains|three)|everything)`;
const DOMAIN_COMMAND_OBJECT_RE = new RegExp(`^\\s*(${DOMAIN_COMMAND_ALIAS}(?:\\s*(?:,\\s*(?:(?:&|\\band\\b)\\s*)?|(?:&|\\band\\b)\\s*)${DOMAIN_COMMAND_ALIAS})*)(?:\\s+(?:domains?|matching|again|please|too|also|as\\s+well))*\\s*(?:$|[,;:.!?]|\\s(?:for\\s+(?:now|a\\s+(?:while|bit)|(?:a|\\d+)\\s+(?:days?|weeks?|months?))|until|till)\\b)`, "i");
const DOMAIN_OPT_OUT_RE = /^\s*(?:(?:the|all|me\s+(?:from|off(?:\s+of)?))\s+){0,2}(?=(love|career|dating|romance|slop(?:\.date|\s+date)?|friendships?|friends?(?:\.help|\s+help)|business|peon(?:\.biz|\s+biz)?)\b)/i;

export function smsDomainCommand(text: string): DomainCommand | null {
  if (PARTICIPATION_CATEGORY_SUFFIX_RE.test(text.trim()) || isPostingCommand(text)) return null;
  const cmd = parseDomainCommand(text);
  if (!cmd) return null;
  if (cmd.action === "list") return cmd;
  const norm = text.normalize("NFKC").trim().replace(/[‘’]/g, "'");
  const prefix = DOMAIN_COMMAND_PREFIX_RE.exec(norm);
  if (norm.split(/\s+/).length > 12 || !prefix) return null;
  const rest = norm.slice(prefix[0].length);
  const optOut = prefix[1] ? DOMAIN_OPT_OUT_RE.exec(rest) : null;
  const object = DOMAIN_COMMAND_OBJECT_RE.exec(optOut ? rest.slice(optOut[0].length) : rest)?.[1] ?? optOut?.[1];
  return object ? parseDomainCommand(`${prefix[0]} ${object}`) : null;
}

class RouteAuthorityExpiredError extends Error {}

export function venueProviderFromEnv(
  pool: SQL,
  clock: Clock,
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: typeof fetch,
): CompositeVenueProvider | undefined {
  const providers: VenueExternalProvider[] = [];
  const google = new GooglePlacesProvider({ env, ...(fetchImpl ? { fetchImpl } : {}) });
  if (google.isConfigured()) providers.push(google);
  const yelp = new YelpFusionProvider({ env, ...(fetchImpl ? { fetchImpl } : {}) });
  if (yelp.isConfigured()) providers.push(yelp);
  if (providers.length === 0) return undefined;
  return new CompositeVenueProvider({ pool, providers, clock });
}

export class NetworkService implements RuntimeHost {
  readonly sql: SQL;
  readonly meetup: PgMeetupStore;
  readonly venueProvider?: CompositeVenueProvider;
  readonly workEmailTransport?: WorkEmailTransport;
  readonly videoMeetingTransport?: VideoMeetingTransport;
  private readonly externalEventFetch?: typeof fetch;
  private readonly supplyGapListeners: Array<(signal: SupplyGapPocketSignal) => Promise<void> | void> = [];
  readonly profileSuggestions: ProfileSuggestions;
  private readonly suggestionIdentity?: SuggestionIdentityResolver;
  private readonly suggestionAuthorization?: SuggestionAuthorization;
  private readonly suggestionRevokedOwner?: SuggestionRevokedOwnerResolver;
  private readonly suggestionWithdrawalOwner?: SuggestionWithdrawalOwnerResolver;
  readonly clock: Clock;
  readonly instance: string;
  readonly audit: AuditSink;
  private relayHookFor!: (app: AppId) => RelayClassifierHook;
  readonly apps: Record<AppId, AppInfo>;
  readonly people: PeopleStore;
  readonly accounts: Accounts;
  readonly outboundRecipientKey: RecipientWindowKey;
  /** The single inbox and notification scheduler; undefined when turned off. */
  readonly notify?: Notifier;
  /** Address to (runtime, member) for the notify sink, filled by the notify directory. */
  private readonly notifyTargets = new Map<string, { rt: NetworkRuntime; memberId: MemberId }>();
  private notificationClaimSurfaces?: (tx: SQL, personId: string, phoneKey: string, app: string) => Promise<readonly Surface[]>;
  /** One runtime per network, in platform.networks order (ntwrk first). */
  readonly runtimes = new Map<string, NetworkRuntime>();
  readonly log: (line: string) => void;
  private readonly env: Env;
  private judgeQualifications?: JudgeQualification[];
  private readonly judgeModel: string;
  private readonly tokens: Map<string, RoleGrant[]>;
  private readonly consoleToken?: string;
  private readonly secret?: string;
  private readonly secrets: Partial<Record<AppId, string>>;
  private readonly lumaWebhookSecret?: string;
  private readonly lumaGuestFetch?: typeof fetch;
  private readonly hashKey: string;
  private readonly expectedInvitations: ExpectedMemberInvitations;
  private readonly seedInvitations: SeedInvitations;
  private readonly profileFactEdits: ProfileFactEdits;
  private readonly homeHelpVenueKey: ReturnType<typeof createSecretKey>;
  private readonly calendarTokenKey: string;
  /** The inbound inbox: one row per provider message, handled once and in order per sender (inbox.ts). */
  readonly inbox: Inbox;
  private readonly cap: number;
  private readonly apiOptions: ServiceOptions["publicApi"];
  private api?: PublicApi;
  private readonly copies = new Map<AppId, Copy>();
  private readonly forgetListeners: Array<(ctx: MemberHookContext) => Promise<unknown> | unknown> = [];
  private readonly accountEraseListeners: Array<(personId: string) => Promise<unknown> | unknown> = [];
  private readonly banListeners: Array<(phoneHashes: readonly string[]) => Promise<unknown> | unknown> = [];
  private readonly tickListeners: Array<() => Promise<unknown>> = [];
  /** Private member photos (love; verified adults only). */
  readonly photos: PhotoService;
  readonly photoRelay: PhotoRelayService;
  readonly photoRelayFlow: PhotoRelayFlow;
  private readonly photoPages: PhotoPages;
  /** Photos sent by text (photoIntake.ts). */
  readonly photoIntake: PhotoIntake;
  readonly photoLinks: PhotoUploadLinks;
  /** Review items already alerted for passing their app's SLA (this instance). */
  private readonly slaAlerted = new Set<string>();
  private readonly photoBaseUrl?: string;
  /** Estimated cost per event, per app and per day (cost.ts, network.cost_ledger): OTP codes, photo ratings, LLM calls. */
  readonly cost: CostLedger;

  private readonly relayClassifier?: RelayClassifierHook;
  private readonly preJoinLlm?: LLM;
  private readonly judgeAbort = new AbortController();
  private readonly reviewJudgeWorker: ReviewJudgeWorker;
  private readonly engineBudgets = new Map<AppId, { budget: LLMBudget; day: string | null }>();

  private readonly routePolicy: NetworkRoutePolicy | undefined;
  private readonly calendarScheduling?: CalendarSchedulingBridge;
  readonly connectedSources: ConnectedSourcesService;
  readonly vouching: VouchingStore;
  private readonly stripeIdentityFetch?: typeof fetch;
  private readonly stripeIdentityStore: StripeIdentityStore;
  readonly trajectoryWriter?: BufferedTrajectoryWriter;
  readonly fallback: ExternalFallbackOrchestrator;
  readonly externalMatchmaker: ExternalMatchmakerRunner;
  private readonly recentSupplyGapSignals: SupplyGapPocketSignal[] = [];
  private signupAttributionTableExists?: boolean;
  private readonly pendingJoinDrafts = new Map<string, { app: AppId; draft: string; at: number }>();
  private readonly pendingJoinGeo = new Map<string, { zip?: string; neighborhood?: string; at: number }>();
  private readonly pendingLaneConsents = new Map<string, LaneOffer>();

  /** Clear in-memory pending signup/lane maps for a phone (either one app on `leave` or all apps on global STOP / underage decline). */
  private clearPendingPhoneMaps(phoneKey: string, appId?: AppId): void {
    if (appId) {
      const scoped = `${phoneKey}:${appId}`;
      this.pendingJoinDrafts.delete(scoped);
      this.pendingLaneConsents.delete(scoped);
      return;
    }
    this.pendingJoinGeo.delete(phoneKey);
    const prefix = `${phoneKey}:`;
    for (const k of this.pendingJoinDrafts.keys()) {
      if (k === phoneKey || k.startsWith(prefix)) this.pendingJoinDrafts.delete(k);
    }
    for (const k of this.pendingLaneConsents.keys()) {
      if (k === phoneKey || k.startsWith(prefix)) this.pendingLaneConsents.delete(k);
    }
  }

  /** True when any mounted lane runtime (friendship/love/career) has matching live in `city` (or any city). */
  anyLaneMatchingLive(city?: string): boolean {
    let anyCityLive = false;
    for (const lane of this.runtimes.values()) {
      if (lane.app.id === "ntwrk") continue;
      if (!lane.matchingAllowed || !lane.net.matchingEnabled()) continue;
      if (!city || lane.city === city) return true;
      anyCityLive = true;
    }
    return !city && anyCityLive;
  }

  /**
   * Smart, human pre-signup responder for Turn 2+ or direct pre-join questions ("huh?", "is it free?",
   * "what cities?", "how many people?"). Keeps Turn 1's 10DLC disclosure verbatim, uses the live LLM
   * with hard safety/style guardrails when available, and never copy-pastes Turn 1 verbatim on repeat turns.
   */
  private async preJoinReply(app: AppInfo, rawText: string, count: number, ask: string): Promise<string> {
    const trimmed = rawText.trim();
    if (SKEPTICAL_JOIN_RE.test(trimmed)) return SKEPTICAL_JOIN_PRIVACY_REPLY;

    const isPrice = isPreJoinPriceQuestion(trimmed);
    const isCities = isPreJoinCitiesQuestion(trimmed);
    const qa = networkQaCommand(trimmed);
    const isDirectPreQuestion = isPrice || isCities || qa?.kind === "stats" || qa?.kind === "how_it_works";

    if (count <= 1 && !isDirectPreQuestion) return ask;

    if (app.id === "ntwrk" && this.preJoinLlm) {
      try {
        const raw = await this.preJoinLlm.chat(
          [
            {
              role: "system",
              content:
                "You are Eliza, a chill, friendly AI matchmaker for The Network (18+ real-world intros for friends, dating, and work via text — free to join, no app, nothing public, both sides say yes first, live in NYC, SF/Bay Area, LA, Chicago, and Miami). "
                + "The person texting has NOT joined yet. Reply naturally to what they just said in 1-2 short casual sentences (under 290 chars, at most one question mark). "
                + "Rules: zero corporate/ad speak, never use jargon like \"double opt-in\", never name slop.date/peon.biz/friends.help, never invent member names or guarantee matches, never ask for sensitive data, and gently invite them to reply with their first name, birth year, and zip code or city if they want in.",
            },
            { role: "user", content: trimmed.slice(0, 300) },
          ],
          { singleRequest: true, maxTokens: 120, temperature: 0.5, deadlineMs: 2500 },
        );
        const cleaned = raw.replace(/\s+/g, " ").replace(/^["'“”]+|["'“”]+$/g, "").trim();
        const valid =
          cleaned.length >= 16
          && cleaned.length <= 320
          && !/^[\[{]/.test(cleaned)
          && !PRE_JOIN_FORBIDDEN_DOMAINS_RE.test(cleaned)
          && styleViolations(cleaned, { contactAllow: ["https://ntwrk.party"] }).length === 0;
        if (valid) return cleaned;
      } catch {
        // Fall through cleanly to deterministic human replies when offline / timed out.
      }
    }

    if (isPrice) {
      return "Totally free to join — no subscription, no app to download. If you want in (18+), just reply with your first name, birth year, and zip code or city.";
    }
    if (isCities) {
      return "We're live in New York, SF / Bay Area, LA, Chicago, and Miami right now. Want in (18+)? Just reply with your first name, birth year, and zip code or city.";
    }
    if (qa?.kind === "stats") {
      try {
        const { total } = await this.eligibleActiveMemberCounts();
        const sizeBit = total <= 1
          ? "We're live and just getting started"
          : `We're live and growing with ${total} active members across NYC, SF, LA, Chicago, and Miami`;
        return `${sizeBit} — profiles stay private and both sides say yes first. Want in (18+)? Reply with your first name, birth year, and zip.`;
      } catch {
        // Fall through cleanly
      }
    }
    if (qa?.kind === "how_it_works") {
      return "Super simple: text me who you want to meet (friends, dating, or work), I look in the background, and I only intro people when both sides say yes. Want in (18+)? Reply with your first name, birth year, and zip.";
    }
    if (app.id !== "ntwrk") {
      return ask;
    }
    if (count === 2) {
      return "Haha fair — quick version: you text me who you want to meet (friends, dating, or work), and I only intro people when both sides say yes. Nothing public, no app. Want in? Reply with your first name, birth year, and zip (like Alex, 1995, 10012).";
    }
    return "No pressure at all — whenever you want to try it (18+), just send your first name, birth year, and zip code or city. Text STOP anytime if you'd rather not hear from me.";
  }

  private async eligibleActiveMemberCounts(targetCity?: string): Promise<{ total: number; inCity: number }> {
    const nowTs = new Date(this.clock.now());
    const cityFilter = targetCity ?? "";
    const [counts] = await this.sql<{ total_members: number; city_members: number }[]>`
      select
        count(distinct m.person_id)::int as total_members,
        count(distinct m.person_id) filter (where ${cityFilter} <> '' and coalesce(m.profile->>'homeCity', '') = ${cityFilter})::int as city_members
      from platform.memberships m
      join platform.people p on p.id = m.person_id
      where m.state = 'active'
        and m.review is null
        and p.deleted_at is null
        and coalesce(p.lowest_age, 18) >= 18
        and not exists (
          select 1 from platform.bans b
          where b.person_id = p.id or (p.phone_hash is not null and b.phone_hash = p.phone_hash)
        )
        and not exists (
          select 1 from platform.staff_safety_holds h
          where h.person_id = p.id
            and (h.app_id is not null or exists (select 1 from platform.apps a where not (a.id = any(h.released_apps))))
        )
        and not exists (
          select 1 from platform.person_safety_quarantine q
          where q.person_id = p.id::text and q.active = true and q.cleared_at is null
        )
        and not exists (
          select 1 from platform.person_minor_signals ms
          where ms.person_id = p.id
        )
        and not exists (
          select 1 from platform.signup_eligibility se
          where se.person_id = p.id and se.eligible_at > ${nowTs}
        )
        and not exists (
          select 1 from platform.phone_identities ph
          where ph.person_id = p.id and ph.hold is not null
        )
    `;
    return { total: counts?.total_members ?? 0, inCity: counts?.city_members ?? 0 };
  }

  private unifiedProfileDeps(): UnifiedProfileDeps {
    return {
      people: this.people,
      runtimeOfMember: (app, memberId) => this.runtimeOfMember(app, memberId),
      runtimeFor: app => this.runtimeFor(app),
      now: () => this.clock.now(),
      log: this.log,
    };
  }

  private sharedGroupDeps(): SharedGroupDeps {
    return {
      accounts: this.accounts,
      people: this.people,
      apps: this.apps,
      runtimeOfMember: (app, memberId) => this.runtimeOfMember(app, memberId),
      now: () => this.clock.now(),
      log: this.log,
    };
  }

  constructor(o: ServiceOptions) {
    this.relayClassifier = o.relayClassifier;
    this.trajectoryWriter = o.trajectoryWriter ?? undefined;
    this.clock = o.clock ?? new RealClock();
    this.instance = o.instance ?? `${process.pid}`;
    this.log = o.log ?? console.log;
    this.env = o.env ?? process.env;
    this.judgeModel = judgeModelOf(this.env);
    this.routePolicy = networkRoutePolicy(this.env);
    this.calendarScheduling = calendarSchedulingBridgeFromEnv(this.env, () => this.clock.now(), o.calendarFreeBusyFetch);
    this.secret = o.webhookSecret;
    this.consoleToken = o.consoleToken || undefined;
    this.secrets = o.webhookSecrets ?? {};
    this.lumaWebhookSecret = o.lumaWebhookSecret ?? this.env.LUMA_WEBHOOK_SECRET;
    this.lumaGuestFetch = o.lumaGuestFetch;
    this.cap = o.personDailyCap ?? PERSON_DAILY_CAP;
    const turnProblem = turnSecretProblem(this.env);
    if (turnProblem) throw new Error(turnProblem);
    for (const v of RETIRED_ENV) if (this.env[v]) this.log(`${v} is retired and ignored: STOP, START and HELP are answered inside the signed turn (README "The Eliza seam")`);
    this.apiOptions = o.publicApi;
    this.apps = applyLaunchAgePolicy(o.apps ?? APPS, this.env);
    this.stripeIdentityFetch = o.stripeIdentityFetch;
    const key = this.env.PLATFORM_HASH_KEY ?? (devShortcutsAllowed(this.env) ? DEV_HASH_KEY : undefined);
    if (!key) throw new Error("PLATFORM_HASH_KEY is required in production and outside PLATFORM_ENV=dev");
    this.hashKey = key;
    this.outboundRecipientKey = recipientWindowHasher(key);
    this.expectedInvitations = new ExpectedMemberInvitations(key, () => this.clock.now(), app => this.apps[app]);
    this.seedInvitations = new SeedInvitations(key, () => this.clock.now());
    this.profileFactEdits = new ProfileFactEdits(key, () => this.clock.now());
    this.homeHelpVenueKey = createSecretKey(Buffer.from(hkdfSync("sha256", key, "thenetwork", "private-home-help-venue-v1", 32)));
    this.calendarTokenKey = Buffer.from(hkdfSync("sha256", key, "thenetwork", "meetup-ics-token-v1", 32)).toString("hex");
    const minLength = devShortcutsAllowed(this.env) ? undefined : MIN_SECRET_LENGTH;
    this.tokens = serviceTokenGrants(o.tokens, isProduction(this.env), minLength);
    if (minLength && this.consoleToken && this.consoleToken.length < minLength) throw new Error(`NETWORK_SERVICE_CONSOLE_TOKEN must be at least ${minLength} characters`);
    // Cloud holds the turn secret; it must never also be a staff bearer (PR #4: the agent credential was never the console token).
    const turnSecret = this.env.SERVICE_TURN_SECRET;
    if (turnSecret && [...this.tokens.keys(), ...(this.consoleToken ? [this.consoleToken] : [])].some(t => safeEqual(t, turnSecret))) {
      throw new Error("SERVICE_TURN_SECRET must differ from NETWORK_SERVICE_CONSOLE_TOKEN and every NETWORK_SERVICE_TOKENS token");
    }
    const calendarSecret = this.env.NETWORK_CALENDAR_FREE_BUSY_SECRET;
    if (this.calendarScheduling && calendarSecret && [...this.tokens.keys(), ...(this.consoleToken ? [this.consoleToken] : [])].some(t => safeEqual(t, calendarSecret)))
      throw new Error("NETWORK_CALENDAR_FREE_BUSY_SECRET must differ from console and staff tokens");
    const requested: NetworkSpec[] = o.networks?.length ? o.networks : [{ id: o.id ?? "ntwrk:nyc" }];
    const specs = requested.map(spec => {
      const { app, city } = splitNetworkId(spec.id);
      if (!this.apps[app]) throw new Error(`network ${spec.id}: unknown app "${app}"`);
      return { ...spec, id: `${app}:${city}`, app, city };
    });
    // Each parallel network tick holds one advisory-lock connection plus a worker connection, so keep at least 2 * specs.length + 4 to prevent pool self-deadlock.
    this.sql = new SQL({ url: o.url, max: Math.max(8, 2 * specs.length + 4), connection: { application_name: `network-service:${this.instance}` } });
    this.stripeIdentityStore = createPgStripeIdentityStore({ networkSql: this.sql, platformSql: this.sql });
    this.connectedSources = new ConnectedSourcesService({
      sql: this.sql,
      env: this.env,
      now: () => this.clock.now(),
      fetchImpl: o.connectedSourcesFetch,
      onFactsAccepted: async (personId, sourceApp) => {
        const memberships = await this.people.memberships(personId);
        const person = await this.people.getPerson(personId);
        const age = person?.lowestAge ?? ADULT_AGE;
        for (const m of memberships) {
          if (m.app === sourceApp || m.state !== "active") continue;
          const rt = (await this.runtimeOfMember(m.app, m.memberId)) ?? this.runtimeFor(m.app);
          if (!rt) continue;
          await syncSharedProfileToTarget(this.unifiedProfileDeps(), personId, {
            app: m.app,
            memberId: m.memberId,
            runtime: rt,
            age,
          }).catch(() => {});
        }
      },
    });
    this.meetup = new PgMeetupStore(this.sql, this.clock);
    this.vouching = new VouchingStore({
      sql: this.sql,
      hashKey: this.hashKey,
      env: this.env,
      ...(o.vouchingMode !== undefined ? { mode: o.vouchingMode } : {}),
      now: () => this.clock.now(),
      log: this.log,
    });
    this.onEraseAccount(personId => this.vouching.erasePerson(personId));
    this.venueProvider = o.venueProvider !== undefined
      ? (o.venueProvider ?? undefined)
      : venueProviderFromEnv(this.sql, this.clock, this.env, o.venueProviderFetch);
    this.workEmailTransport = o.workEmailTransport !== undefined
      ? (o.workEmailTransport ?? undefined)
      : workEmailTransportFromEnv(this.env, this.clock, o.workCommsFetch);
    this.videoMeetingTransport = o.videoMeetingTransport !== undefined
      ? (o.videoMeetingTransport ?? undefined)
      : videoMeetingTransportFromEnv(this.env, this.clock, o.workCommsFetch);
    this.externalEventFetch = o.externalEventFetch ?? o.lumaGuestFetch;
    if (o.onSupplyGap) this.supplyGapListeners.push(o.onSupplyGap);
    const allowLiveFallback = this.env.NETWORK_EXTERNAL_FALLBACK_LIVE === "1";
    const simulatedFallbackAllowed = isSimulatedExternalProviderAllowed(this.env);
    const onSupplyGapHandler = async (signal: SupplyGapPocketSignal) => {
      await this.emitSupplyGap(signal);
    };
    if (o.fallback) {
      if (!simulatedFallbackAllowed && o.fallback.hasSimulatedProvider()) {
        throw new SimulatedExternalProviderForbiddenError(
          `Refusing SimulatedExternalProvider outside dev/simulation mode (PLATFORM_ENV=${this.env.PLATFORM_ENV ?? "undeclared"}). Set NETWORK_EXTERNAL_FALLBACK_LIVE=1 to use real external providers.`,
        );
      }
      this.fallback = o.fallback;
    } else if (allowLiveFallback || simulatedFallbackAllowed) {
      this.fallback = new ExternalFallbackOrchestrator({
        clock: this.clock,
        sql: this.sql,
        env: this.env,
        allowLiveNetwork: allowLiveFallback,
        onSupplyGap: onSupplyGapHandler,
      });
    } else if (this.externalFallbackEnabled()) {
      throw new SimulatedExternalProviderForbiddenError(
        `NETWORK_EXTERNAL_FALLBACK is enabled outside dev/simulation mode (PLATFORM_ENV=${this.env.PLATFORM_ENV ?? "undeclared"}) without NETWORK_EXTERNAL_FALLBACK_LIVE=1; refusing SimulatedExternalProvider.`,
      );
    } else {
      this.fallback = new ExternalFallbackOrchestrator({
        clock: this.clock,
        sql: this.sql,
        env: this.env,
        allowLiveNetwork: false,
        providers: [],
        onSupplyGap: onSupplyGapHandler,
      });
    }
    const runnerHmacKey = this.hashKey.length >= 16
      ? this.hashKey
      : createHash("sha256").update(this.hashKey).digest("hex");
    this.externalMatchmaker = o.externalMatchmakerRunner ?? new ExternalMatchmakerRunner({
      clock: this.clock,
      env: this.env,
      fetchImpl: o.externalMatchmakerFetch,
      meetup: this.meetup,
      hmacSecret: runnerHmacKey,
      platformPhoneHash: phone => this.phoneKey(phone),
      log: this.log,
    });
    const profileReview = profileReviewFromEnv(this.env, () => this.clock.now());
    this.suggestionIdentity = o.profileSuggestionIdentity ?? profileReview.profileSuggestionIdentity;
    this.suggestionAuthorization = o.profileSuggestionAuthorization ?? profileReview.profileSuggestionAuthorization;
    this.suggestionRevokedOwner = o.profileSuggestionRevokedOwner ?? profileReview.profileSuggestionRevokedOwner;
    this.suggestionWithdrawalOwner = o.profileSuggestionWithdrawalOwner ?? profileReview.profileSuggestionWithdrawalOwner;
    this.profileSuggestions = new ProfileSuggestions(this.sql, this.suggestionAuthorization ?? (async () => false));
    this.people = o.people ?? new PgPeopleStore(this.sql, forgetUnboundPhoneConnectorData);
    this.cost = new CostLedger({ sink: new PgCostSink(this.sql), clock: this.clock, rates: costRatesFromEnv(this.env), log: this.log });
    const dev = devShortcutsAllowed(this.env);
    if (!dev && (o.reviewJudge !== undefined || o.engineJudge !== undefined)) throw new Error("reviewJudge and engineJudge injection is for tests in PLATFORM_ENV=dev");
    const reviewLimits = reviewJudgeLimitsFromEnv(this.env);
    const engineLimits = engineJudgeLimitsFromEnv(this.env);
    const keyReady = (setting: "JUDGE_PROVIDER" | "RECOMMENDER_PROVIDER") =>
      providerKeyPresent(this.env, this.env[setting]) === "present" && providerKeyPresent(process.env, process.env[setting]) === "present";
    const reviewJudges = new Map<AppId, ReviewJudge>();
    const minorReviewJudges = new Map<AppId, ReviewJudge>();
    const judgeProvider = this.env.JUDGE_PROVIDER || "surplus";
    const judgeFor = (app: AppId): ReviewJudge | undefined => {
      if (dev) return o.reviewJudge ?? undefined;
      if (!keyReady("JUDGE_PROVIDER")) return undefined;
      const known = reviewJudges.get(app);
      if (known) return known;
      const judge = modelReviewJudge(judgeLLM(this.cost.llmHooks(app, "review_judge", { entityType: "opportunity" })), this.judgeModel, judgeProvider);
      reviewJudges.set(app, judge);
      return judge;
    };
    const minorJudgeFor = (app: AppId): ReviewJudge | undefined => {
      if (dev) return o.reviewJudge ?? undefined;
      const frontierProvider = isFrontierProvider(judgeProvider) ? judgeProvider : "surplus";
      const frontierReady = providerKeyPresent(this.env, frontierProvider) === "present"
        && providerKeyPresent(process.env, frontierProvider) === "present";
      if (!frontierReady) return undefined;
      const known = minorReviewJudges.get(app);
      if (known) return known;
      const frontierModel = isFrontierReviewModel(this.judgeModel) ? this.judgeModel : DEFAULT_MODEL;
      const judge = modelReviewJudge(
        frontierJudgeLLM(this.cost.llmHooks(app, "review_judge", { entityType: "opportunity" }), this.env),
        frontierModel,
        frontierProvider,
      );
      minorReviewJudges.set(app, judge);
      return judge;
    };
    const engineLLMs = new Map<AppId, LLM>();
    const engineJudgeFor = (app: AppId): LLM | undefined => {
      if (dev) return o.engineJudge ?? undefined;
      if (!keyReady("RECOMMENDER_PROVIDER")) return undefined;
      const known = engineLLMs.get(app);
      if (known) return known;
      const budget = new LLMBudget(engineLimits);
      budget.spentMicro = engineLimits.maxCostMicro;
      this.engineBudgets.set(app, { budget, day: null });
      const llm = recommenderLLM({ ...this.cost.llmHooks(app, "engine_judge", { entityType: "run" }), budget });
      engineLLMs.set(app, llm);
      return llm;
    };
    if (dev && !o.engineJudge) this.log("[engine-judge] no engine judge injected: heuristic matching only (dev)");
    this.preJoinLlm = o.preJoinLlm !== undefined ? (o.preJoinLlm ?? undefined) : (!dev ? engineJudgeFor("ntwrk") : undefined);
    this.reviewJudgeWorker = new ReviewJudgeWorker({
      clock: this.clock, cost: this.cost, judgeFor, minorJudgeFor, limits: reviewLimits, log: this.log,
      teenFacts: (rt, memberId) => this.teenAccountFacts(rt, memberId),
      activeCitiesFor: app => {
        let count = 0;
        for (const rt of this.runtimes.values()) if (rt.app.id === app) count++;
        return count;
      },
    });
    this.accounts = new Accounts(this.people, { hashKey: this.hashKey, now: () => this.clock.now(), apps: id => this.apps[id], hooks: this.hooks(), sql: this.sql });
    if (o.notify !== false) this.notify = new Notifier(o.notify ?? new PgNotifyStore(this.sql), { get: personId => this.notifyRecipient(personId) });
    const hasDedicatedLaneRuntimes = specs.some(s => s.app !== "ntwrk");
    for (const { id, app, city, matchingEnabled } of specs) {
      // Dev only: the stored switch of these networks starts on (a new state); production always starts off.
      const devOn = (o.devMatching ?? []).includes(id);
      if (devOn && !devShortcutsAllowed(this.env)) throw new Error("devMatching is for PLATFORM_ENV=dev only: production matching is turned on by an admin in the console");
      // Founder Decision #2: ntwrk.party is the hub/account shell, never a separate 4th duplicate matching pool
      // when dedicated lane runtimes (friendship/love/career) are mounted.
      const hubPoolDisabled = app === "ntwrk" && hasDedicatedLaneRuntimes;
      const engineLLM = engineJudgeFor(app);
      const calendarLinksEnabled = o.calendarLinks === true || this.env.NETWORK_CALENDAR_REVEAL_LINKS === "1";
      const defaultGrowth = this.env.NETWORK_GROWTH_PINGS === "1"
        ? true
        : this.vouching.activeMode() === "soft_priority_vouch"
          ? false
          : undefined;
      const rawQuiet = this.env.NETWORK_QUIET_PROACTIVE?.trim().toLowerCase();
      const defaultQuietProactive = rawQuiet === "0" || rawQuiet === "false" || rawQuiet === "off"
        ? false
        : (rawQuiet === "1" || rawQuiet === "true" || rawQuiet === "on" || this.vouching.activeMode() === "soft_priority_vouch");
      const network = {
        arrivalBriefs: city !== "nyc",
        ...(defaultGrowth !== undefined ? { growth: defaultGrowth } : {}),
        ...(defaultQuietProactive ? { quietProactive: true } : {}),
        ...o.network,
        ...(engineLLM ? { engineLLM } : {}),
        ...(calendarLinksEnabled && !o.network?.calendarLinkFor
          ? { calendarLinkFor: (opp: Parameters<NonNullable<NetworkOptions["calendarLinkFor"]>>[0], recipient: MemberId) => this.calendarLinkFor(app, opp, recipient) }
          : {}),
        judgeReviewer: judgeFor(app)?.reviewer ?? REVIEW_JUDGE_REVIEWER,
        allowMinors: allowMinorsFromEnv(this.env),
        ...(hubPoolDisabled ? { hubMatchingLive: () => this.anyLaneMatchingLive(city) } : {}),
        ...(devOn && !hubPoolDisabled ? { matchingEnabled: true } : {}),
      };
      // The homes this network owns (runtimeForHome): its own city, and for the app's first network
      // every home that no network of the app serves.
      const mine = specs.filter(x => x.app === app);
      const cities = conversationCities().filter(c => (mine.find(x => x.city === c) ?? mine[0])?.id === id);
      this.runtimes.set(id, new NetworkRuntime(this, { id, app: this.apps[app], city, cities, matchingAllowed: hubPoolDisabled ? false : (matchingEnabled ?? true), network, calendarScheduling: this.calendarScheduling, adapter: o.adapter }));
    }
    this.photoBaseUrl = o.photoBaseUrl ?? this.env.PHOTO_VIEW_BASE_URL ?? undefined;
    this.photos = new PhotoService({
      people: this.people, meta: new PgPhotoStore(this.sql), storage: o.photoStorage === null ? undefined : o.photoStorage ?? photoStorageFromEnv(this.env),
      signingKey: key, now: () => this.clock.now(), rater: o.photoRater && this.cost.meterRater(o.photoRater), log: this.log,
      eligible: (personId, app, tx) => this.verifiedAdult(personId, app, tx),
      banned: (personId, tx) => this.personBanned(personId, tx),
      onRating: (personId, app, score, subject, selected) => this.writeRating(personId, app, score, subject, selected),
      onReadiness: (personId, app, diagnostic, subject, selected) => this.writePhotoReadiness(personId, app, diagnostic, subject, selected),
      onRemoved: (personId, app) => this.dropRatings(personId, app),
    });
    this.photoRelay = new PhotoRelayService({
      store: new PgPhotoRelayStore(this.sql), photos: this.photos, sql: this.sql, signingKey: key, hashKey: this.hashKey, now: () => this.clock.now(),
      screen: o.photoScreen ?? photoScreenFromEnv(this.env, { onCall: call => void this.cost.record({
        app: call.app, kind: "other", provider: "workers_ai", costUsd: this.cost.rates.clefPhotoUsd, unitCostUsd: this.cost.rates.clefPhotoUsd,
        detail: { purpose: "photo_screen", model: call.model, outcome: call.outcome, ...(call.status ? { status: call.status } : {}), ...(call.inputTokens ? { inputTokens: call.inputTokens } : {}) },
      }).catch((e: unknown) => this.log(`[cost] photo screen cost row failed (${call.app}): ${(e as Error).message}`)) }),
      origin: app => this.siteOrigin(this.apps[app]),
      authorize: (input, tx) => this.photoRelayParties(input, tx),
      threads: (app, personId) => this.photoRelayThreads(app, personId),
    });
    this.photoRelayFlow = new PhotoRelayFlow({
      sql: this.sql, relay: this.photoRelay, photos: this.photos, now: () => this.clock.now(), log: this.log, phoneKey: e164 => this.phoneKey(e164),
      reply: (rt, e164, text, key) => this.direct(rt, e164, text, key, "reply"),
      runtimeOfMember: (app, memberId) => this.runtimeOfMember(app, memberId),
      parties: input => this.photoRelayParties(input),
      domain: app => this.apps[app].domain,
    });
    this.photoPages = new PhotoPages({
      relay: this.photoRelay, photos: this.photos, sql: this.sql,
      actions: {
        consent: async (personId, app, draftId, revision) => {
          const memberId = await this.photoMember(personId, app);
          return memberId ? this.photoRelayFlow.consent(personId, app, draftId, revision, memberId) : { state: "refused", text: PHOTO_RELAY_TEXT.unavailable };
        },
        takeBack: async (personId, app, shareRef) => {
          const memberId = await this.photoMember(personId, app);
          return memberId ? this.photoRelayFlow.takeBack(personId, app, memberId, shareRef) : { state: "nothing_open" };
        },
        report: (recipientPersonId, app, offerId) => this.photoRelayFlow.report(recipientPersonId, app, offerId),
      },
      timeZoneOf: async (personId, app) => {
        const memberId = await this.photoMember(personId, app);
        return memberId ? this.photoRelayFlow.memberZone(app, memberId) : undefined;
      },
    });
    this.photoLinks = new PhotoUploadLinks({
      sql: this.sql, photos: this.photos, hashKey: this.hashKey, now: () => this.clock.now(), log: this.log,
      origin: app => this.siteOrigin(this.apps[app]),
      held: async (personId, app, tx) => { const hold = await currentStaffHold(tx, app, personId); return hold.local !== null || hold.global !== null; },
    });
    this.photoIntake = new PhotoIntake({
      people: this.people, accounts: this.accounts, photos: this.photos, links: this.photoLinks, phoneKey: e164 => this.phoneKey(e164), now: () => this.clock.now(),
      fetchMedia: o.fetchMedia ?? ((url, maxBytes) => fetchMediaCapped(url, maxBytes, this.env)), log: this.log,
      reply: async (e164, text, key) => { const rt = this.runtimeFor("love"); if (rt) await this.direct(rt, e164, text, key, "reply"); },
    });
    this.audit = o.audit ?? new PgAudit(o.auditUrl ?? o.url);
    this.inbox = new Inbox({ sql: this.sql, clock: this.clock, log: this.log, senderKey: sender => this.phoneKey(sender), handle: (ev, app) => this.inbound(ev, app && isAppId(app) ? { app } : {}) });
  }

  /** Reuse canonical account policy inside the caller's existing PostgreSQL transaction. */
  accountsFor(tx: SQL): Accounts {
    return new Accounts(new PgPeopleStore(tx), { hashKey: this.hashKey, now: () => this.clock.now(), apps: id => this.apps[id], sql: tx });
  }

  private homeHelpAuthority(user?: StaffUser) {
    return createBoundedHomeHelpAuthority({
      accountsFor: tx => this.accountsFor(tx), appInfo: app => this.apps[app],
      routeOfMember: (app, city) => this.conversationNetworkId(app, city), now: () => this.clock.now(),
      engineConfig: app => this.runtimeFor(app)?.wiring.engine,
      reviewerAuthorized: async (_tx, reviewer) => !!user && user.id === reviewer.staffId && allowed(user, ["safety"], reviewer.app, "real"),
    });
  }

  private async localExchangeEnabled(e164: string): Promise<boolean> {
    const person = await this.accounts.personFor(e164);
    if (!person) return false;
    const host = (await this.people.memberships(person.id)).find(m => m.state !== "removed" && m.state !== "invited"
      && typeof m.profile?.lanesPreferences === "object" && m.profile.lanesPreferences !== null);
    return (host?.profile.lanesPreferences as { exchangeEnabled?: unknown } | undefined)?.exchangeEnabled === true;
  }

  private async homeHelpSender(tx: SQL, rt: NetworkRuntime, memberId: MemberId, sender: string): Promise<boolean> {
    return await boundedHomeHelpSenderCurrent(this.accountsFor(tx), rt.app, { memberId, e164: sender })
      && await this.homeHelpAuthority().ownerEligible(tx, { app: rt.app.id, requesterId: memberId });
  }

  private homeHelpConsent() {
    const now = () => this.clock.now();
    return new BoundedHomeHelpConsent(new BoundedHomeHelp(this.homeHelpAuthority(), now),
      (tx, app, actor) => boundedHomeHelpSenderCurrent(this.accountsFor(tx), this.apps[app], actor), now);
  }

  private homeHelpVenue() {
    const consent = this.homeHelpConsent();
    return new BoundedHomeHelpVenue((tx, key) => consent.currentConsent(tx, key), this.homeHelpVenueKey, () => this.clock.now());
  }

  private async privateHomeHelpVenue(app: AppInfo, who: Who, input: HomeHelpVenueRequest): Promise<HomeHelpVenueAnswer | undefined> {
    const runtime = this.runtimeFor(app.id);
    const id = homeHelpPlanId(input.id);
    if (!runtime?.net.allowedCategories.has("help") || !id || !who.personId) return;
    return runtime.scoped(async tx => {
      const accounts = this.accountsFor(tx);
      const participant = await accounts.activeMembership(app, who);
      if (!participant || !canBeMatched(await accounts.lowestAge(who.e164, participant.person))) return;
      const actor = { app: app.id, memberId: participant.membership.memberId };
      const version = { id, revision: input.revision };
      if (input.action === "status") {
        const step = await homeHelpAddressStepOf(tx, this.homeHelpConsent(), { app: app.id, ...version }, actor.memberId, this.clock.now());
        if ((await accounts.activeMembership(app, who))?.membership.memberId !== actor.memberId) return;
        return homeHelpAddressStatus(step);
      }
      const venue = this.homeHelpVenue();
      if (input.action === "reveal") {
        const result = await venue.reveal(tx, actor, version);
        // Recheck this session's exact phone binding after taking the roster locks.
        if (result && (await accounts.activeMembership(app, who))?.membership.memberId === actor.memberId) return result;
        return;
      }
      const changed = input.action === "submit"
        ? await venue.submit(tx, actor, { ...version, address: input.address })
        : await venue.revoke(tx, actor, version);
      if (changed) return {};
    });
  }

  async homeHelpNoticeCurrent(tx: SQL, app: AppInfo, noticeId: string, memberId: MemberId, to: string, body: string): Promise<boolean> {
    if (!await boundedHomeHelpSenderCurrent(this.accountsFor(tx), app, { memberId, e164: to })) return false;
    const notice = await this.homeHelpConsent().pendingNoticeById(tx, app.id, noticeId, memberId);
    return !!notice && boundedHomeHelpConsentCard(notice) === body;
  }

  async homeHelpRecipientStopped(tx: SQL, app: AppId, memberId: MemberId): Promise<void> {
    await this.homeHelpConsent().invalidateForMember(tx, app, memberId);
  }

  /** Only the verified sender of the current signed turn can receive a forwarding link. */
  stageMemberInvitation(rt: NetworkRuntime, request: MemberInviteRequest): StagedMemberInvitation | undefined {
    if (!rt.signedMemberTurn(request.inviterId, request.messageId)) return;
    if (request.disposition === "review") {
      const { inviterId: inviterMemberId, relationship, durationMonths, depth, reviewReasons, at } = request;
      const id = memberInvitationReviewId(this.hashKey, rt.app.id, inviterMemberId, request.requestId);
      return { status: "review", review: { id, inviterMemberId, relationship, durationMonths, depth, reviewReasons, at } };
    }
    return this.invitationLink(rt.app, request.inviterId, request.relationship, request, request.at);
  }

  private invitationLink(app: AppInfo, inviterMemberId: MemberId, relationship: InviteRelationship,
    evidence: MemberInviteEvidence, at: number, reviewId?: string): Extract<StagedMemberInvitation, { status: "issued" }> {
    const { token, tokenHash } = newMemberInvitation(this.hashKey, app.id);
    return { status: "issued", referral: { tokenHash, inviterMemberId }, url: memberInvitationLink(app, token), relationship, evidence, at, reviewId };
  }

  private async invitationOwner(tx: SQL, app: AppInfo, memberId: string, sender?: string): Promise<boolean> {
    const [row] = await tx`select m.person_id, m.home_city, ph.e164 from network.members m join platform.phone_identities ph on ph.person_id=m.person_id
      where m.app_id=${app.id} and m.id=${memberId} and m.account_status='active' and not m.opted_out and ph.hold is null
      and (${sender ?? null}::text is null or ph.e164=${sender ?? null})
      order by ph.last_seen_at desc nulls last, ph.e164 limit 1`;
    if (!row) return false;
    const accounts = this.accountsFor(tx);
    const e164 = row.e164 as string;
    const binding = await accounts.activeMembership(app, { e164, personId: row.person_id as string });
    if (binding?.membership.memberId !== memberId || !canBeMatched(await accounts.lowestAge(e164, binding.person))) return false;
    const owner = this.runtimeForHome(app.id, row.home_city as string);
    if (!owner) return false;
    const [stored] = await tx`select state from network.network_state where id=${owner.id}`;
    const state = stored?.state;
    return !!state && storedInviterCurrent((typeof state === "string" ? JSON.parse(state) : state) as NetworkState, memberId, this.clock.now());
  }

  async saveMemberInvitation(tx: SQL, rt: NetworkRuntime, staged: StagedMemberInvitation): Promise<void> {
    const turn = this.inboundTurn();
    const inviterId = staged.status === "issued" ? staged.referral.inviterMemberId : staged.review.inviterMemberId;
    if (!turn || !await this.invitationOwner(tx, rt.app, inviterId, turn.from)) throw new InvitationUnavailable();
    if (staged.status === "review") return holdMemberInvitation(tx, rt.app.id, staged.review);
    const approval = staged.reviewId && await releaseMemberInvitationReview(tx, rt.app.id, staged.reviewId, inviterId, staged.at);
    await storeMemberInvitation(tx, rt.app.id, staged.referral, staged.relationship, staged.at, approval ? approval.expiresAt : undefined, staged.evidence);
  }

  private async referralFor(app: AppId, token: string, at: number, verifiedPhone: string): Promise<EnrollmentReferral | undefined> {
    const hash = memberInvitationHash(this.hashKey, app, token);
    const rt = this.runtimeFor(app);
    if (!hash || !rt) return;
    return rt.scoped(async tx => {
      const referral = await findMemberInvitation(tx, app, hash, at);
      if (!referral) {
        const seed = await this.seedInvitations.findRecipient(tx, {app, token, e164: verifiedPhone});
        if (seed && await this.invitationRecipientMayRedeem(tx, app, verifiedPhone)) return seed;
        return;
      }
      if (!await this.invitationOwner(tx, rt.app, referral.inviterMemberId)) return;
      try { await this.expectedInvitationBinding(tx, app, hash, verifiedPhone); }
      catch (error) { if (error instanceof InvitationUnavailable) return; throw error; }
      return referral;
    });
  }

  private async expectedInvitationBinding(tx: SQL, app: AppId, tokenHash: string, to: string): Promise<string | undefined> {
    const [invite] = await tx<{expected_recipient_hash: string | null}[]>`select expected_recipient_hash
      from platform.member_invitations where app_id=${app} and token_hash=${tokenHash} for update`;
    if (!invite) throw new InvitationUnavailable();
    if (!invite.expected_recipient_hash) return;
    if (!await this.expectedInvitations.verifyRecipient(tx, {app, tokenHash, to}) || !await this.invitationRecipientMayRedeem(tx, app, to)) {
      throw new InvitationUnavailable();
    }
    return invite.expected_recipient_hash;
  }

  private async invitationRecipientMayRedeem(tx: SQL, app: AppId, to: string): Promise<boolean> {
    const accounts = this.accountsFor(tx);
    return !await accounts.held(to) && !await accounts.banned(to) && !await accounts.store.isSuppressed(accounts.phoneHash(to))
      && !await isBridgeDigestSuppressed(tx, this.env, "phone", to, this.clock.now())
      && resolveConsent(await accounts.store.lastConsent(to, app)) !== "opted_out";
  }

  private async eligibleExpectedInviteRecipient(tx: SQL, app: AppId, to: string): Promise<boolean> {
    const accounts = this.accountsFor(tx);
    const phone = await accounts.store.findPhone(to);
    if (normalizePhone(to) !== to || phone?.personId || phone?.hold || await accounts.banned(to)
      || await accounts.store.isSuppressed(accounts.phoneHash(to))
      || await isBridgeDigestSuppressed(tx, this.env, "phone", to, this.clock.now())
      || resolveConsent(await accounts.store.lastConsent(to, app)) === "opted_out") return false;
    const age = await accounts.lowestAge(to, undefined);
    return age === undefined || canJoin(age);
  }

  private async expectedInvitationText(tx: SQL, app: AppInfo, memberId: MemberId, link: string): Promise<string | undefined> {
    if (!isMemberInvitationLink(app, link)) return;
    const [member] = await tx<{name: string}[]>`select name from network.members where app_id=${app.id} and id=${memberId}`;
    const name = member?.name?.trim().split(/\s+/u)[0];
    if (!name || !/^[\p{L}][\p{L}\p{M}'’-]{0,39}$/u.test(name)) return;
    return `${name} invited you to ${app.domain}, an app from The Network that helps people connect. Join if you want.\n${link}\nReply DECLINE INVITE or STOP to opt out.`;
  }

  private expectedInvitationCarrier(rt: NetworkRuntime): BlooioAdapter | undefined {
    const adapter = rt.adapter;
    return adapter instanceof BlooioAdapter && adapter.name === "blooio" ? adapter : undefined;
  }

  async admitExpectedInvitation(tx: SQL, rt: NetworkRuntime, row: {id: string; to: string; text: string}): Promise<boolean> {
    if (!this.expectedInvitationCarrier(rt)) return false;
    const pending = await this.expectedInvitations.currentDelivery(tx, {app: rt.app.id, id: row.id, to: row.to, body: row.text});
    return !!pending && await this.invitationOwner(tx, rt.app, pending.inviterMemberId)
      && await this.eligibleExpectedInviteRecipient(tx, rt.app.id, row.to);
  }

  async claimExpectedInvitation(tx: SQL, rt: NetworkRuntime, row: {id: string; to: string; text: string}): Promise<void> {
    if (!await this.expectedInvitations.markDeliveryAttempt(tx, {app: rt.app.id, id: row.id, to: row.to, body: row.text})) {
      throw new Error("Expected invitation changed before claim");
    }
  }

  private async photoRelayParties(input: { app: AppId; threadId: string; senderPersonId: string }, transaction?: SQL) {
    if (this.routePolicy) return;
    const read = async (tx: SQL) => {
      await tx`select set_config('app.app_id', ${input.app}, true)`;
      const [member] = await tx`select m.id,m.home_city from network.members m join platform.memberships p
        on p.app_id=m.app_id and p.member_id=m.id and p.person_id=m.person_id
        where m.app_id=${input.app} and m.person_id=${input.senderPersonId}`;
      const rt = member && this.runtimeForHome(input.app, member.home_city as string);
      return rt?.relayPhotoParties(input, tx);
    };
    return transaction ? read(transaction) : this.sql.begin(read);
  }

  private async photoRelayThreads(app: AppId, senderPersonId: string): Promise<{ id: string; label: string }[]> {
    if (this.routePolicy) return [];
    return this.sql.begin(async tx => {
      await tx`select set_config('app.app_id', ${app}, true)`;
      const [member] = await tx`select m.id,m.home_city from network.members m join platform.memberships p
        on p.app_id=m.app_id and p.member_id=m.id and p.person_id=m.person_id
        where m.app_id=${app} and m.person_id=${senderPersonId}`;
      const rt = member && this.runtimeForHome(app, member.home_city as string);
      if (!rt) return [];
      const [row] = await tx`select state from network.network_state where id=${rt.pg.id}`;
      if (!row?.state) return [];
      const state = (typeof row.state === "string" ? JSON.parse(row.state) : row.state) as NetworkState;
      const threads: { id: string; label: string }[] = [];
      for (const op of state.opps.filter(o => o.participants.includes(member.id as MemberId))) {
        const pair = await rt.relayPhotoParties({ app, threadId: op.id, senderPersonId }, tx);
        if (!pair) continue;
        const [other] = await tx`select name from network.members where app_id=${app} and id=${pair.recipientMemberId}`;
        threads.push({ id: op.id, label: typeof other?.name === "string" ? other.name.trim().split(/\s+/)[0] || "Your match" : "Your match" });
      }
      return threads;
    });
  }

  /** The service for every row of platform.networks, with the platform.apps policy rows. */
  static async fromDatabase(o: Omit<ServiceOptions, "networks" | "apps" | "id">): Promise<NetworkService> {
    const sql = new SQL({ url: o.url, max: 1 });
    try {
      const nets = await sql`select id, matching_enabled from platform.networks order by (app_id = 'ntwrk') desc, matching_enabled desc, (city = 'nyc') desc, id`;
      const rows = await sql`select id, name, domain, min_join_age, min_match_age, join_mode from platform.apps`;
      const apps = { ...APPS };
      for (const r of rows as any[]) if (isAppId(r.id)) apps[r.id as AppId] = { ...APPS[r.id as AppId], name: r.name, domain: r.domain, minJoinAge: r.min_join_age, minMatchAge: r.min_match_age, joinMode: r.join_mode };
      return new NetworkService({ ...o, apps, networks: (nets as any[]).map(r => ({ id: r.id, matchingEnabled: r.matching_enabled })) });
    } finally { await sql.close(); }
  }

  // ------------------------------------------------------------------ the networks
  /** The first network: The Network's (ntwrk) primary network when it runs here. The single-network API below uses it. */
  get main(): NetworkRuntime {
    return this.runtimeFor("ntwrk") ?? this.runtimes.values().next().value!;
  }
  get net() { return this.main.net; }
  get pg() { return this.main.pg; }
  get store() { return this.main.store; }
  get adapter() { return this.main.adapter; }
  get lastTick() { return this.main.lastTick; }
  /** Address to member of The Network (the first network). */
  memberOf = (address: string): MemberId | undefined => this.main.memberOf(address);
  /** The network of an app (and a city; default its primary network: matching-allowed NYC, else matching-allowed, else NYC, else first). */
  runtimeFor(app: AppId, city?: string): NetworkRuntime | undefined {
    if (city !== undefined) {
      for (const r of this.runtimes.values()) if (r.app.id === app && r.city === city) return r;
      return undefined;
    }
    let best: NetworkRuntime | undefined;
    let bestRank = -1;
    for (const r of this.runtimes.values()) {
      if (r.app.id !== app) continue;
      const rank = (r.matchingAllowed ? 2 : 0) + (r.city === "nyc" ? 1 : 0);
      if (rank > bestRank) { best = r; bestRank = rank; }
    }
    return best;
  }
  /** A registered home owns its conversation; an unserved home uses this app's existing default. */
  runtimeForHome(app: AppId, homeCity: string): NetworkRuntime | undefined {
    return this.runtimeFor(app, homeCity) ?? this.runtimeFor(app);
  }

  conversationNetworkId(app: AppId, homeCity: string): string | undefined {
    return this.runtimeForHome(app, homeCity)?.id;
  }

  /** The same registry ownership is used by snapshot loading, address books and member actions. */
  async runtimeOfMember(app: AppId, memberId: string): Promise<NetworkRuntime | undefined> {
    const [row] = await this.runtimeFor(app)?.scoped(tx => tx`select home_city from network.members where app_id=${app} and id=${memberId} and account_status not in ('invited','removed')`) ?? [];
    return row ? this.runtimeForHome(app, row.home_city) : undefined;
  }
  private async calendarSchedulingOwner(request: CalendarOwnerRequest): Promise<CalendarSchedulingOwner | undefined> {
    const app = this.apps[request.app];
    if (!app) return;
    const binding = await this.accounts.activeMembership(app, { e164: request.e164, personId: null });
    if (!binding) return;
    const rt = await this.runtimeOfMember(request.app, binding.membership.memberId);
    return rt?.calendarSchedulingOwner(request.e164, binding.membership.memberId);
  }

  private copyOf(app: AppInfo): Copy {
    if (app.id === "ntwrk") return ntwrkCopy;
    let c = this.copies.get(app.id);
    if (!c) { c = copyFor(brandOf(app)); this.copies.set(app.id, c); }
    return c;
  }
  private phoneKey(e164: string) { return keyedHash(this.hashKey, `phone:${e164}`); }
  private siteOrigin(app: AppInfo): string { return stagingSiteOrigins(this.env)[app.id] ?? `https://${app.domain}`; }

  /** Check the schema, then let each network deliver what a restart left waiting. */
  async start() {
    const missing: string[] = [];
    for (const t of REQUIRED_TABLES) {
      const [r] = await this.sql`select to_regclass(${t}) is not null as ok`;
      if (!r?.ok) missing.push(t);
    }
    if (missing.length) throw new Error(`the database is missing ${missing.join(", ")}: run pnpm run db:migrate (runbook-real 1.1, runbook-platform)`);
    // The database and the process must agree on the environment (the 555-01xx guard reads the database's).
    const declared = platformEnv(this.env);
    const [envRow] = await this.sql`select value from platform.settings where key = 'environment'`;
    if (declared && envRow?.value !== declared) throw new Error(`PLATFORM_ENV is ${declared} but platform.settings.environment is ${envRow ? envRow.value : "missing"}: fix one of them`);
    const injected = this.relayClassifier;
    this.relayHookFor = injected ? () => injected : relayClassifierFromEnv(this.env, this.log, this.cost, { now: () => this.clock.now() });
    await replayPrivacyAtStart(this);
    for (const app of this.engineBudgets.keys()) await this.refreshEngineBudget(app);
    for (const rt of this.runtimes.values()) await rt.start();
  }

  /** One tick on every network, each under its own lock. True when any network ran (one network: whether it ran). */
  async tick(): Promise<boolean> {
    await this.inboxTick();
    await this.refreshEngineBudgets();
    const ran: NetworkRuntime[] = [];
    for (const rt of this.runtimes.values()) if (await rt.tick()) ran.push(rt);
    if (ran.length) await this.reviewJudgeTick(ran);
    await this.connectedSources.refreshDueContinuousGoogleSources()
      .catch(e => this.log(`[connected-sources] continuous refresh waits: ${(e as Error).message}`));
    await this.purge();
    return ran.length > 0;
  }

  async refreshEngineBudgets(onlyIfDayChanged = false): Promise<void> {
    const today = dayOf(this.clock.now());
    for (const [app, entry] of this.engineBudgets) {
      if (onlyIfDayChanged && entry.day === today) continue;
      await this.refreshEngineBudget(app).catch(e => this.log(`[engine-judge] the budget refresh waits for the next tick (${app}): ${(e as Error).message}`));
    }
  }

  private reviewJudgeConcurrency(): number {
    const raw = Number(this.env.NETWORK_REVIEW_JUDGE_CONCURRENCY);
    return Number.isSafeInteger(raw) && raw >= 1 ? Math.min(raw, 16) : 4;
  }

  async reviewJudgeTick(runtimes: readonly NetworkRuntime[] = [...this.runtimes.values()]): Promise<void> {
    await this.refreshEngineBudgets(true);
    const limit = Math.max(1, Math.min(this.reviewJudgeConcurrency(), runtimes.length));
    let next = 0;
    await Promise.all(Array.from({ length: limit }, async () => {
      while (next < runtimes.length) {
        const rt = runtimes[next++]!;
        await this.reviewJudgeWorker.run(rt, this.judgeAbort.signal)
          .catch(e => this.log(`[review-judge] the judge pass waits for the next tick (${rt.id}): ${(e as Error).message}`));
      }
    }));
  }

  private async refreshEngineBudget(app: AppId): Promise<void> {
    const entry = this.engineBudgets.get(app);
    if (!entry) return;
    const day = dayOf(this.clock.now());
    const { spentMicros, requests } = await llmUsageForDay(this.sql, app, day, "engine_judge");
    if (entry.day !== day) {
      entry.budget.spentMicro = spentMicros;
      entry.budget.requests = requests;
      entry.day = day;
    } else {
      entry.budget.spentMicro = Math.max(entry.budget.spentMicro, spentMicros);
      entry.budget.requests = Math.max(entry.budget.requests, requests);
    }
  }

  /**
   * RuntimeHost.afterTick: after a tick that ran on this instance, the review SLA alerts and, once a
   * week, the bias monitor of a network whose app takes photos. Each logs "[alert] ..." lines that the
   * host's log alerts pick up (archived deployment guide); a failure is logged and never stops the tick.
   */
  async afterTick(rt: NetworkRuntime): Promise<void> {
    await this.recoverInvitationJoins(rt);
    await this.recoverSeedInvitationJoins(rt).catch(() => this.log(`[invite] seed projection waits for retry (${rt.id})`));
    if (this.runtimeFor(rt.app.id) === rt) await rt.scoped(async tx => {
      const now = this.clock.now();
      await purgeExpiredMemberInvitationReviews(tx, rt.app.id, now);
      await this.expectedInvitations.purgeExpired(tx, rt.app.id);
      await this.seedInvitations.purgeExpired(tx, rt.app.id);
      await this.profileFactEdits.purgeExpired(tx, rt.app.id);
      await tx`delete from platform.calendar_invites where app_id=${rt.app.id} and expires_at<=${new Date(now)}`;
      await tx`delete from platform.member_invitations
        where app_id=${rt.app.id} and expires_at<=${new Date(now)} and (redeemed_at is null or projected_at is not null)`;
    }).catch(() => this.log(`[purge] invitations failed (${rt.id})`));
    if (this.runtimeFor(rt.app.id) === rt) await rt.scoped(async tx => {
      const app = rt.app.id;
      const expired = await tx`select id from network.bounded_home_help where app_id=${app} and phase<>'Closed'
        and expires_at<=${new Date(this.clock.now())} order by expires_at,id limit 20`;
      const store = new BoundedHomeHelp(this.homeHelpAuthority(), () => this.clock.now());
      for (const row of expired) await store.expire(tx, { app, id: row.id as string });
      await this.homeHelpVenue().purgeExpired(tx, app);
    }).catch(() => this.log(`[purge] home-help plans failed (${rt.id})`));
    if (rt.net.allowedCategories.has("help")) await this.projectHomeHelpConsent(rt).catch(() => this.log(`[home-help] consent projection waits (${rt.id})`));
    if (isAppId(rt.app.id) && isCity(rt.city) && !rt.net.quietProactiveEnabled()) {
      await queueReviewedGatheringInvitations(rt, tx => this.accountsFor(tx), () => this.clock.now())
        .catch(() => this.log(`[gathering] invitation projection waits (${rt.id})`));
      await queueGatheringNotices(rt, tx => this.accountsFor(tx), () => this.clock.now())
        .catch(() => this.log(`[gathering] RSVP notice projection waits (${rt.id})`));
    }
    for (const line of slaAlerts(rt.id, rt.net.reviewQueue(), this.clock.now(), DEFAULT_SLA_HOURS[rt.app.id], this.slaAlerted)) this.log(line);
    if (PHOTO_APPS.includes(rt.app.id) && this.runtimeFor(rt.app.id) === rt) {
      const { expired } = await this.photoRelayFlow.tick(rt.app.id)
        .catch(e => { this.log(`[photo-relay] the photo pass waits for the next tick (${rt.id}): ${(e as Error).message}`); return { expired: 0 }; });
      if (expired) this.log(`[alert] review SLA ${rt.id}: ${expired} selected photo(s) expired unsent before a review`);
    }
    if (PHOTO_APPS.includes(rt.app.id)) await this.weeklyBias(rt);
    if (rt.matchingAllowed && rt.net.matchingEnabled() && !rt.net.quietProactiveEnabled() && this.readinessCoachingEnabled(rt)) {
      await this.proactiveReadinessCoachingTick(rt).catch(e => this.log(`[readiness-coaching] pass waits (${rt.id}): ${(e as Error).message}`));
    }
    if (!rt.net.quietProactiveEnabled() && this.externalFallbackEnabled(rt)) {
      await this.proactiveColdStartFallbackTick(rt).catch(e => this.log(`[fallback] proactive cold-start pass waits (${rt.id}): ${(e as Error).message}`));
      await this.proposeWarmSharedExternalEventPeers(rt).catch(e => this.log(`[fallback] warm shared event peers pass waits (${rt.id}): ${(e as Error).message}`));
    }
    if (!rt.net.quietProactiveEnabled() && this.externalMatchmakerAutonomousEnabled(rt) && this.runtimeFor(rt.app.id) === rt) {
      await this.runExternalMatchmakerTick({
        appIds: [rt.app.id],
        ...(isCity(rt.city) ? { cities: [rt.city as City] } : {}),
      }).catch(e => this.log(`[external-matchmaker] autonomous pass waits (${rt.id}): ${(e as Error).message}`));
    }
    if (this.env.MEETUP_OAUTH_ACCESS_TOKEN?.trim() && this.runtimeFor(rt.app.id) === rt) {
      await this.pollMeetupExternalEvents(rt.app.id).catch(e => this.log(`[external-events] meetup poll waits (${rt.id}): ${(e as Error).message}`));
    }
    if (!rt.net.quietProactiveEnabled() && this.runtimeFor(rt.app.id) === rt) {
      await this.sweepCompletedExternalEventInvites(rt).catch(e => this.log(`[external-events] post-event invite sweep waits (${rt.id}): ${(e as Error).message}`));
    }
    for (const f of this.tickListeners) await f().catch(e => this.log(`[tick] after-tick listener failed: ${(e as Error).message}`));
  }

  private isQuietProactive(rt?: NetworkRuntime): boolean {
    if (rt) return rt.net.quietProactiveEnabled();
    for (const r of this.runtimes.values()) if (r.net.quietProactiveEnabled()) return true;
    return false;
  }

  private externalFallbackEnabled(rt?: NetworkRuntime): boolean {
    if (this.isQuietProactive(rt)) return false;
    const raw = this.env.NETWORK_EXTERNAL_FALLBACK?.trim().toLowerCase();
    return raw === "1" || raw === "true";
  }

  private readinessCoachingEnabled(rt?: NetworkRuntime): boolean {
    if (this.isQuietProactive(rt)) return false;
    const raw = this.env.NETWORK_READINESS_COACHING?.trim().toLowerCase();
    return raw === "1" || raw === "true";
  }

  /**
   * Evaluate empty-state and photo-readiness coaching for one verified adult member using
   * `photoReadinessDiagnostic` and `classifyEmptyStateRemedy` (`ConsentNetwork.coldStartRemedyFor`).
   * Never runs for minors or held/inactive members, and never exposes aesthetic scores.
   */
  async evaluateMemberReadinessCoaching(
    rt: NetworkRuntime,
    memberId: MemberId,
    opts: { densityTier?: "sparse" | "medium" | "dense"; reason?: string } = {},
  ): Promise<{
    remedy: ReturnType<NetworkRuntime["net"]["coldStartRemedyFor"]>;
    photoDiagnostic: PhotoReadinessDiagnostic | null;
    text: string | null;
  }> {
    const now = this.clock.now();
    const appId = rt.app.id;
    const loaded = await rt.scoped(async tx => {
      await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
      const [member] = await tx<(AgeRow & {
        id: string;
        person_id: string | null;
        age: number | null;
        account_status: string;
        opted_out: boolean;
        minor_signal_at: Date | null;
        banned: boolean | null;
        staff_held: boolean | null;
        report_held: boolean | null;
        age_conflict: boolean | null;
      })[]>`
        select m.id, m.person_id::text as person_id, coalesce(a.age, m.age) as age, a.age as matching_age,
          m.account_status, m.opted_out, a.minor_signal_at, a.banned, a.staff_held, a.report_held,
          (greatest(a.birth_lower, a.floor_birth_lower) is not null
            and least(a.birth_upper, a.floor_birth_upper) is not null
            and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)) as age_conflict,
          ${birthColumns(tx)}
        from network.members m
        left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        where m.app_id = ${appId} and m.id = ${memberId}
        limit 1`;
      if (!member) return undefined;
      const [facets, intents, photoCountRows] = await Promise.all([
        tx<{ id: string; tags: string[]; value: string; privacy_scope: string }[]>`
          select id, tags, value, privacy_scope from network.facets
          where app_id = ${appId} and member_id = ${memberId} and status = 'confirmed'`,
        tx<{ id: string }[]>`
          select id from network.intents
          where app_id = ${appId} and member_id = ${memberId} and status = 'active'
          order by created_at desc, id limit 1`,
        appId === "love" && member.person_id
          ? tx<{ n: number }[]>`
              select count(*)::int as n from platform.photos
              where person_id = ${member.person_id}::uuid and app_id = ${appId}
                and stored_at is not null and deleted_at is null`.catch(() => [{ n: 0 }])
          : Promise.resolve([{ n: 0 }]),
      ]);
      return { member, facets, intentId: intents[0]?.id ?? `${memberId}:active`, storedPhotoCount: Number(photoCountRows[0]?.n ?? 0) };
    });
    if (!loaded) return { remedy: null, photoDiagnostic: null, text: null };
    const { member, facets, intentId, storedPhotoCount } = loaded;
    if (
      member.account_status !== "active"
      || member.opted_out
      || member.minor_signal_at != null
      || member.banned === true
      || member.staff_held === true
      || member.report_held === true
      || member.age_conflict === true
      || birthFieldsOf(member, now).ageConflict === true
    ) {
      return { remedy: null, photoDiagnostic: null, text: null };
    }
    const age = effectiveAgeOf(member, now) ?? member.age ?? undefined;
    if (!canBeMatched(age) || isMinor(age ?? 0)) {
      return { remedy: null, photoDiagnostic: null, text: null };
    }
    const readinessFacet = facets.find(f => f.id === photoReadinessFacetId(memberId));
    const storedDiagnostic = readinessFacet ? parsePhotoReadiness(readinessFacet.tags ?? []) : undefined;
    const ageVerified = !!member.person_id && await this.verifiedAdult(member.person_id, appId).catch(() => false);
    const photoDiagnostic = appId === "love"
      ? resolveLovePhotoReadiness({ age, ageVerified, storedPhotoCount, storedDiagnostic })
      : null;
    const photoReadinessIssues = Boolean(photoDiagnostic && !photoDiagnostic.ready);
    const reason = opts.reason ?? "no_candidates";
    const remedy = await rt.readState(net => net.coldStartRemedyFor(intentId, memberId, reason, {
      appId,
      ...(isCity(rt.city) ? { city: rt.city } : {}),
      ...(opts.densityTier ? { densityTier: opts.densityTier } : {}),
      ...(photoReadinessIssues ? { photoReadinessIssues: true } : {}),
    }));
    const rawText = emptyStateCoachingText(remedy, photoDiagnostic);
    if (!rawText || appearanceLeak(rawText) !== null) {
      return { remedy, photoDiagnostic, text: null };
    }
    const privateFactValues = facets
      .filter(f => f.privacy_scope === "agent_private" && f.id !== photoReadinessFacetId(memberId) && f.id !== `${memberId}:appearance` && typeof f.value === "string" && f.value.trim().length >= 4)
      .map(f => f.value.trim());
    const memberGuard = new LeakGuard({ forbidden: privateFactValues, facts: privateFactValues, canaries: [], contacts: true });
    if (memberGuard.check(rawText, { exceptOwner: memberId }).length > 0) {
      return { remedy, photoDiagnostic, text: null };
    }
    return { remedy, photoDiagnostic, text: rawText };
  }

  /**
   * Proactive readiness coaching tick: delivers helpful, non-judgmental coaching (photo readiness,
   * intent clarity, facet enrichment, or step-ahead recalibration) to verified adult members facing
   * empty-state blockers, throttled to at most one nudge per remedy kind per 7 days.
   */
  async proactiveReadinessCoachingTick(
    rt: NetworkRuntime,
    opts: { minWaitHours?: number; photoOnly?: boolean } = {},
  ): Promise<number> {
    if (rt.net.quietProactiveEnabled() || !isCity(rt.city)) return 0;
    const appId = rt.app.id;
    if (opts.photoOnly && appId !== "love") return 0;
    const now = this.clock.now();
    const minWaitHours = opts.minWaitHours ?? 24;
    const city = rt.city as City;
    const { activeMembers, activeGatheringMembers } = await rt.scoped(async tx => {
      await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
      const [rows, gatheringRows] = await Promise.all([
        tx<(AgeRow & {
          id: string;
          joined_at: Date | null;
          age: number | null;
          unanswered_proactive: number;
          participation_state: ParticipationState;
          participation_window: unknown;
          prefs: Partial<Preferences> | null;
          minor_signal_at: Date | null;
          banned: boolean | null;
          staff_held: boolean | null;
          report_held: boolean | null;
          age_conflict: boolean | null;
        })[]>`
          select m.id, m.joined_at, coalesce(a.age, m.age) as age, a.age as matching_age,
            m.unanswered_proactive, m.participation_state, m.participation_window, m.prefs,
            a.minor_signal_at, a.banned, a.staff_held, a.report_held,
            (greatest(a.birth_lower, a.floor_birth_lower) is not null
              and least(a.birth_upper, a.floor_birth_upper) is not null
              and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)) as age_conflict,
            ${birthColumns(tx)}
          from network.members m
          left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
          where m.app_id = ${appId}
            and m.home_city = ${city}
            and m.account_status = 'active'
            and not m.opted_out
            and not (m.participation_state = 'paused' and m.participation_window is null)
            and not coalesce((m.prefs->>'onlyWhenAsked')::boolean, false)
            and a.minor_signal_at is null
            and not coalesce(a.banned, false)
            and not coalesce(a.staff_held, false)
            and not coalesce(a.report_held, false)
          order by m.joined_at asc nulls last, m.id asc`,
        tx<{ member_id: string }[]>`
          select distinct r.member_id
          from network.monthly_gathering_rsvps r
          join network.monthly_gatherings g
            on g.app_id = r.app_id and g.id = r.gathering_id and g.revision = r.revision
          where r.app_id = ${appId} and r.choice <> 'withdrawn' and g.ends_at > ${new Date(now)}
        `.catch(() => []),
      ]);
      return {
        activeMembers: rows,
        activeGatheringMembers: new Set(gatheringRows.map(r => r.member_id)),
      };
    });
    if (activeMembers.length === 0) return 0;
    const activeOppMembers = new Set<string>();
    for (const opp of rt.net.opps.values()) {
      if (opp.stage === "probing" || opp.stage === "scheduled" || opp.stage === "review") {
        for (const p of opp.participants) activeOppMembers.add(p);
      }
    }
    const busyAwaitingKinds = new Set(["probe", "booked", "confirmation", "checkin", "gathering", "feedback"]);
    const awaitingMembers = new Set<string>(
      rt.net.memberList().filter(m => m.awaiting !== undefined && busyAwaitingKinds.has(m.awaiting.kind)).map(m => m.id),
    );
    const adultCount = activeMembers.filter(m => {
      const a = effectiveAgeOf(m, now) ?? m.age ?? 0;
      return canBeMatched(a) && !isMinor(a) && m.age_conflict !== true && birthFieldsOf(m, now).ageConflict !== true;
    }).length;
    const densityTier: "sparse" | "medium" | "dense" = adultCount < 10 ? "sparse" : adultCount < 40 ? "medium" : "dense";
    const weekBucket = Math.floor(now / (7 * DAY));
    let delivered = 0;
    for (const member of activeMembers) {
      const memberId = member.id as MemberId;
      if (effectiveParticipation(member, now).state === "paused") continue;
      if (member.prefs?.onlyWhenAsked === true) continue;
      if (activeOppMembers.has(memberId) || activeGatheringMembers.has(memberId) || awaitingMembers.has(memberId)) continue;
      if ((member.unanswered_proactive ?? 0) >= 2) continue;
      if (member.age_conflict === true || birthFieldsOf(member, now).ageConflict === true) continue;
      const age = effectiveAgeOf(member, now) ?? member.age ?? 0;
      if (!canBeMatched(age) || isMinor(age)) continue;
      const joinedAtMs = member.joined_at instanceof Date ? member.joined_at.getTime() : member.joined_at ? Date.parse(String(member.joined_at)) : NaN;
      if (!Number.isFinite(joinedAtMs)) continue;
      if (Math.floor((now - joinedAtMs) / HOUR) < minWaitHours) continue;
      const evaluation = await this.evaluateMemberReadinessCoaching(rt, memberId, { densityTier });
      if (!evaluation.remedy || !evaluation.text) continue;
      if (evaluation.remedy.stage !== "readiness_coaching") continue;
      if (opts.photoOnly && evaluation.remedy.remedyKind !== "photo_readiness_coaching") continue;
      const sendId = `readiness_coach:${appId}:${memberId}:${evaluation.remedy.remedyKind}:${weekBucket}`;
      const alreadySent = await rt.scoped(tx => tx<{ id: string }[]>`
        select id from network.messages where app_id = ${appId} and id = ${sendId} limit 1
      `).then(rows => rows.length > 0).catch(() => false);
      if (alreadySent) continue;
      await rt.unitOfWork(() => {
        rt.system(memberId, sendId, evaluation.text!, "proactive", "readiness_coaching");
      }).catch(() => {});
      delivered++;
    }
    return delivered;
  }

  private externalMatchmakerAutonomousEnabled(rt?: NetworkRuntime): boolean {
    if (this.isQuietProactive(rt)) return false;
    return isAutonomousExternalMatchmakerEnabled(this.env);
  }

  private fallbackDomainAndKind(appId: AppId, minor: boolean): { domain: ExternalRecDomain; kind: ExternalRecKind } {
    if (minor) return { domain: "friendship", kind: "ExtPublicMunicipalEvent" };
    if (appId === "love") return { domain: "love", kind: "ExtLoveSingles" };
    if (appId === "career") return { domain: "career", kind: "ExtJobOrGig" };
    return { domain: "friendship", kind: "ExtPublicEvent" };
  }

  private async emitSupplyGap(signal: SupplyGapPocketSignal): Promise<void> {
    this.recentSupplyGapSignals.push(signal);
    if (this.recentSupplyGapSignals.length > 100) this.recentSupplyGapSignals.shift();
    this.log(`[supply-gap] ${signal.city}:${signal.domain} adults=${signal.distinctAdults} tags=${signal.tags.join(",")}`);
    for (const listener of this.supplyGapListeners) {
      await listener(signal);
    }
  }

  async proactiveColdStartFallbackTick(rt: NetworkRuntime): Promise<number> {
    if (rt.net.quietProactiveEnabled() || !this.externalFallbackEnabled(rt) || !isCity(rt.city)) return 0;
    const now = this.clock.now();
    const city = rt.city as City;
    const appId = rt.app.id;
    const activeMembers = await rt.scoped(async tx => {
      await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
      return tx<(AgeRow & {
        id: string;
        person_id: string | null;
        age: number | null;
        home_area: string | null;
        joined_at: Date;
        prefs: Record<string, unknown> | null;
        minor_signal_at: Date | null;
        age_conflict: boolean | null;
        banned: boolean | null;
        staff_held: boolean | null;
        report_held: boolean | null;
      })[]>`
        select m.id, m.person_id::text as person_id, coalesce(a.age, m.age) as age, a.age as matching_age,
          m.home_area, m.joined_at, m.prefs,
          a.minor_signal_at, a.banned, a.staff_held, a.report_held,
          (greatest(a.birth_lower, a.floor_birth_lower) is not null
            and least(a.birth_upper, a.floor_birth_upper) is not null
            and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)) as age_conflict,
          ${birthColumns(tx)}
        from network.members m
        left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        where m.app_id = ${appId}
          and m.home_city = ${city}
          and m.account_status = 'active'
          and not m.opted_out
          and a.minor_signal_at is null
          and not coalesce(a.banned, false)
          and not coalesce(a.staff_held, false)
          and not coalesce(a.report_held, false)
          and not (
            greatest(a.birth_lower, a.floor_birth_lower) is not null
            and least(a.birth_upper, a.floor_birth_upper) is not null
            and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)
          )
        order by m.joined_at asc, m.id asc
      `;
    });
    if (activeMembers.length === 0) return 0;
    const personIds = [...new Set(activeMembers.map(m => m.person_id).filter((p): p is string => Boolean(p)))];
    const workModeByPerson = new Map<string, MemberWorkModes>();
    if (appId === "career" && personIds.length > 0) {
      const modeRows = await this.sql<{
        person_id: string;
        jobs_seeking: boolean;
        jobs_offering: boolean;
        gigs_seeking: boolean;
        gigs_offering: boolean;
        cofounder_open: boolean;
      }[]>`
        select person_id::text as person_id, jobs_seeking, jobs_offering, gigs_seeking, gigs_offering, cofounder_open
        from platform.member_work_modes
        where person_id::text = any(${this.sql.array(personIds, "TEXT")})
      `.catch(() => []);
      for (const r of modeRows) {
        workModeByPerson.set(r.person_id, {
          jobsSeeking: r.jobs_seeking,
          jobsOffering: r.jobs_offering,
          gigsSeeking: r.gigs_seeking,
          gigsOffering: r.gigs_offering,
          cofounderOpen: r.cofounder_open,
        });
      }
    }
    const activeVenuesForHybrid = (appId === "friendship" || appId === "ntwrk")
      ? (await this.meetup.listActiveVenues(city).catch(() => [])).filter(v => v.public)
      : [];
    const activePersonas = (appId === "love" || appId === "friendship")
      ? (await this.meetup.listMatchmakerPersonas(city, appId).catch(() => [])).filter(p => p.status === "active")
      : [];
    const eligibleProspects = (appId === "love" || appId === "friendship")
      ? await this.meetup.listEligibleExternalProspects(city, appId, now, { maxRecontacts: 2, limit: 50 }).catch(() => [])
      : [];
    const activeOppMembers = new Set<string>();
    const bestOppScoreByMember = new Map<string, number>();
    for (const opp of rt.net.opps.values()) {
      const scaled = Math.max(0, Math.min(1000, Math.round((opp.score ?? 0) * 1000)));
      if (opp.stage === "probing" || opp.stage === "scheduled") {
        for (const p of opp.participants) {
          activeOppMembers.add(p);
          bestOppScoreByMember.set(p, Math.max(bestOppScoreByMember.get(p) ?? 0, scaled));
        }
      } else if (opp.stage === "review") {
        for (const p of opp.participants) {
          bestOppScoreByMember.set(p, Math.max(bestOppScoreByMember.get(p) ?? 0, scaled));
        }
      }
    }
    const isAgeSafeForFallback = (m: (typeof activeMembers)[number]): boolean => {
      if (m.minor_signal_at != null) return false;
      if (m.banned === true || m.staff_held === true || m.report_held === true) return false;
      if (m.age_conflict === true || birthFieldsOf(m, now).ageConflict === true) return false;
      return true;
    };
    const adultActiveCount = activeMembers.filter(m => isAgeSafeForFallback(m) && !isMinor(m.age ?? 0) && canJoin(m.age ?? 0)).length;
    const minorActiveCount = activeMembers.filter(m => isAgeSafeForFallback(m) && isMinor(m.age ?? 0) && canJoin(m.age ?? 0)).length;
    let delivered = 0;
    const adultGapTags = new Set<string>();
    let waitingAdults = 0;
    const parseMemberGender = (tags: readonly string[]): MemberGender => {
      for (const raw of tags) {
        const t = raw.toLowerCase();
        if (t === "love:gender:woman" || t === "gender:woman" || t === "woman") return "woman";
        if (t === "love:gender:man" || t === "gender:man" || t === "man") return "man";
        if (t === "love:gender:nonbinary" || t === "gender:nonbinary" || t === "nonbinary") return "nonbinary";
      }
      return "unknown";
    };
    const parseMemberSeeks = (tags: readonly string[]): MemberGender[] => {
      const out = new Set<MemberGender>();
      for (const raw of tags) {
        const t = raw.toLowerCase();
        if (t === "love:seeks:woman" || t === "seeks:woman") out.add("woman");
        if (t === "love:seeks:man" || t === "seeks:man") out.add("man");
        if (t === "love:seeks:nonbinary" || t === "seeks:nonbinary") out.add("nonbinary");
      }
      return [...out];
    };
    for (const member of activeMembers) {
      const memberId = member.id as MemberId;
      if (!isAgeSafeForFallback(member)) continue;
      const age = member.age ?? 0;
      if (!canJoin(age)) continue;
      const joinedAtMs = member.joined_at instanceof Date
        ? member.joined_at.getTime()
        : member.joined_at
          ? Date.parse(String(member.joined_at))
          : NaN;
      if (!Number.isFinite(joinedAtMs)) continue;
      const hoursWaited = Math.floor((now - joinedAtMs) / HOUR);
      if (hoursWaited < 24) continue;
      if (activeOppMembers.has(memberId)) continue;
      const minor = isMinor(age);
      const { domain, kind } = this.fallbackDomainAndKind(appId, minor);
      const allFacets = await rt.scoped(tx => tx<{ kind: string; tags: string[]; value: string; privacy_scope: string }[]>`
        select kind, tags, value, privacy_scope from network.facets
        where app_id = ${appId} and member_id = ${memberId}
          and status = 'confirmed'
      `).catch(() => []);
      const shareableFacets = allFacets.filter(f =>
        (f.kind === "interest" || f.kind === "preference" || f.kind === "intent" || f.kind === "skill" || f.kind === "goal")
        && (f.privacy_scope === "matchable" || f.privacy_scope === "shareable"),
      );
      const tags = [...new Set(shareableFacets.flatMap(f => f.tags ?? []).filter(Boolean))].slice(0, 10);
      const allTagLower = new Set(allFacets.flatMap(f => f.tags ?? []).map(t => t.trim().toLowerCase()));
      const excludedEmployers = [...new Set(
        allFacets
          .filter(f => f.kind === "boundary" || (f.tags ?? []).some(t => t.toLowerCase().startsWith("career:exclude:")))
          .flatMap(f => [
            ...(f.tags ?? [])
              .filter(t => t.toLowerCase().startsWith("career:exclude:"))
              .map(t => t.slice("career:exclude:".length).trim()),
            ...(f.kind === "boundary" && /exclude|never.*work.*at|current employer/i.test(f.value)
              ? [f.value.replace(/^.*?(?:exclude|at|employer)[:\s]+/i, "").trim()]
              : []),
          ])
          .filter(v => v.length >= 2 && v.length <= 80),
      )];
      const redLines = {
        ...(allTagLower.has("redline:strict_sober") || allTagLower.has("strict_sober") ? { strictSober: true } : {}),
        ...(allTagLower.has("redline:non_drinker") || allTagLower.has("non_drinker") ? { nonDrinker: true } : {}),
        ...(allTagLower.has("redline:low_walking") || allTagLower.has("low_walking") ? { lowWalking: true } : {}),
        ...(allTagLower.has("redline:low_noise") || allTagLower.has("low_noise") ? { lowNoise: true } : {}),
        ...(allTagLower.has("redline:daytime_only") || allTagLower.has("daytime_only") ? { daytimeOnly: true } : {}),
      };
      const budgetFacet = allFacets.find(f =>
        (f.kind === "boundary" || f.kind === "preference") && /\$\s*(\d{1,4})\b/.test(f.value),
      );
      const maxBudgetMatch = budgetFacet ? /\$\s*(\d{1,4})\b/.exec(budgetFacet.value) : null;
      const maxBudgetCents = maxBudgetMatch ? Number(maxBudgetMatch[1]) * 100 : undefined;
      const workModes = member.person_id ? workModeByPerson.get(member.person_id) : undefined;
      let fallbackCategory: string | undefined;
      const enrichedTags = [...tags];
      if (!minor && appId === "career" && workModes) {
        if (workModes.gigsSeeking) {
          fallbackCategory = "gigs";
          if (!enrichedTags.includes("gig")) enrichedTags.push("gig");
        } else if (workModes.cofounderOpen) {
          fallbackCategory = "cofounder";
          if (!enrichedTags.includes("cofounder")) enrichedTags.push("cofounder");
        } else if (workModes.jobsOffering) {
          fallbackCategory = "talent";
          if (!enrichedTags.includes("talent")) enrichedTags.push("talent");
        } else if (workModes.jobsSeeking) {
          fallbackCategory = "jobs";
        }
      }
      const privateFactValues = allFacets
        .filter(f => f.privacy_scope === "agent_private" && typeof f.value === "string" && f.value.trim().length >= 4)
        .map(f => f.value.trim());
      const memberGuard = new LeakGuard({
        forbidden: privateFactValues,
        facts: privateFactValues,
        canaries: [],
        contacts: false,
      });
      const qualifiedLocalCount = minor
        ? Math.max(0, minorActiveCount - 1)
        : Math.max(0, adultActiveCount - 1);
      const recordedBestScore = bestOppScoreByMember.get(memberId) ?? 0;
      const baselineInNetworkScore = recordedBestScore > 0
        ? recordedBestScore
        : qualifiedLocalCount >= externalDefaultMinInNetwork
          ? (appId === "friendship" ? 500 : 560)
          : 0;
      const externalScoutOptIn = !minor
        && !allTagLower.has("external_scout_opt_out")
        && (
          allTagLower.has("external_scout_opt_in")
          || allTagLower.has("external_sourcing_opt_in")
          || this.env.NETWORK_EXTERNAL_SCOUT_OPT_IN === "1"
        );
      const openTickets = (!minor && (appId === "love" || appId === "friendship"))
        ? await this.meetup.countOpenSourcingTickets(appId, memberId).catch(() => 0)
        : 0;
      const memberGender = parseMemberGender([...allTagLower]);
      const memberSeeks = parseMemberSeeks([...allTagLower]);
      const targetProspectGender: MemberGender = memberSeeks[0] ?? (memberGender === "woman" ? "man" : memberGender === "man" ? "woman" : "unknown");
      const memberCriteria: ExternalProspectMemberCriteria = {
        app: appId,
        city,
        age,
        gender: memberGender,
        ...(memberSeeks.length > 0 ? { seeks: memberSeeks } : {}),
        ...(member.home_area ? { neighborhood: member.home_area } : {}),
        tags,
      };
      let bestProspect: { stored: (typeof eligibleProspects)[number]; score: number } | undefined;
      if (!minor && (appId === "love" || appId === "friendship") && eligibleProspects.length > 0) {
        for (const stored of eligibleProspects) {
          const persona = activePersonas.find(p => p.id === stored.assignedPersonaId);
          const record: ExternalProspectRecord = {
            id: stored.id,
            city: stored.city,
            sourcePlatform: stored.sourcePlatform,
            assignedPersonaId: stored.assignedPersonaId,
            assignedPersonaGender: persona?.gender ?? "female",
            dedupeHash: stored.dedupeHash,
            ...(stored.phoneHash ? { phoneHash: stored.phoneHash } : {}),
            firstName: stored.firstName,
            statedAge: stored.statedAge,
            gender: stored.gender,
            seeks: stored.seeks,
            neighborhood: stored.neighborhood,
            facets: Object.fromEntries(
              Object.entries(stored.facets).filter(([, v]) => typeof v === "string" || typeof v === "boolean") as Array<[string, string | boolean]>,
            ),
            consentState: stored.consentState,
            createdAtMs: stored.createdAt,
            lastContactAtMs: stored.updatedAt,
            expiresAtMs: stored.expiresAt,
            recontactCount: stored.recontactCount,
            inviteAttempts: stored.inviteAttempts,
            held: false,
            redFlagged: false,
          };
          const scored = scoreExternalProspect(memberCriteria, record, now);
          if (scored.admissible && scored.score >= EXTERNAL_PROSPECT_QUALITY_FLOOR) {
            if (!bestProspect || scored.score > bestProspect.score) {
              bestProspect = { stored, score: scored.score };
            }
          }
        }
      }
      const computedExternalRecScore = await this.fallback.estimateBestExternalRecScore({
        appId,
        memberId,
        memberAge: age,
        city,
        domain,
        kind,
        candidateTags: enrichedTags,
        ...(fallbackCategory ? { category: fallbackCategory } : {}),
        ...(member.home_area ? { memberNeighborhood: member.home_area } : {}),
        ...(excludedEmployers.length > 0 ? { excludedEmployers } : {}),
        ...(Object.keys(redLines).length > 0 ? { redLines } : {}),
        ...(maxBudgetCents !== undefined ? { maxBudgetCents } : {}),
        limit: 3,
      }).catch(() => 0);
      const route = evaluateOpportunityRoute({
        app: appId,
        age,
        isMinor: minor,
        qualifiedLocalCount,
        bestInNetworkScore: baselineInNetworkScore,
        waitHours: hoursWaited,
        externalSourcingEligible: externalScoutOptIn && activePersonas.length > 0 && openTickets === 0,
        ...(bestProspect ? { bestExternalProspectScore: bestProspect.score } : {}),
        externalRecAllowed: true,
        bestExternalRecScore: computedExternalRecScore > 0 ? computedExternalRecScore : 600,
      });
      if (route.proactiveExternalSunset || route.route === "in_network") {
        continue;
      }
      if (!minor) {
        waitingAdults++;
        for (const tag of enrichedTags) adultGapTags.add(tag);
      }
      if (route.route === "hybrid_external_event" && !minor && (appId === "friendship" || appId === "ntwrk") && activeVenuesForHybrid.length > 0) {
        const venue = activeVenuesForHybrid[0]!;
        const dayKey = new Date(now).toISOString().slice(0, 10);
        const startAt = now + 72 * HOUR;
        const endAt = startAt + 2 * HOUR;
        const interest = enrichedTags[0] ?? "social";
        await this.meetup.upsertExternalEvent({
          id: `hybrid:${appId}:${city}:${dayKey}:${memberId}`,
          city,
          appId,
          source: "host_native",
          platform: "luma",
          title: `${getCity(city)?.name ?? city.toUpperCase()} ${interest} small table`,
          interest,
          description: `Adult-only (18+) small public table at ${venue.name}. Hosted with Network anchors.`,
          venueId: venue.id,
          isPublic: true,
          startAt,
          endAt,
          anchorMemberId: memberId,
          confirmedNetworkAnchors: 1,
          confirmedNetworkTotal: 1,
          approvedExternalCap: Math.min(5, Math.max(2, (venue.walkInGroupCapacity ?? 8) - 2)),
          hideGuestList: true,
          approvalRequired: true,
          externalCrowdDisclosed: true,
          reviewApproved: false,
          status: "pending_review",
        }).catch(() => {});
      }
      if (
        !minor
        && appId === "love"
        && activePersonas.length > 0
        && !externalScoutOptIn
        && openTickets === 0
        && (route.route === "external_prospect_warm_invite" || route.route === "external_recs_concierge")
        && qualifiedLocalCount < externalDefaultMinInNetwork
      ) {
        const script = buildMemberExpectationScript(getCity(city)?.name ?? city);
        if (memberGuard.check(script, { exceptOwner: memberId }).length === 0) {
          const optInId = `ext_scout_optin:${appId}:${memberId}`;
          await rt.unitOfWork(() => {
            rt.system(memberId, optInId, script, "proactive", "external_fallback");
          }).catch(() => {});
        }
      }
      if (route.route === "external_recs_concierge" || route.route === "external_prospect_warm_invite" || route.route === "hybrid_external_event") {
        const ext = await rt.scoped(tx => this.fallback.fetchRecommendations(tx, {
          appId,
          memberId,
          memberAge: age,
          city,
          domain,
          kind,
          candidateTags: enrichedTags,
          ...(fallbackCategory ? { category: fallbackCategory } : {}),
          ...(member.home_area ? { memberNeighborhood: member.home_area } : {}),
          ...(excludedEmployers.length > 0 ? { excludedEmployers } : {}),
          ...(Object.keys(redLines).length > 0 ? { redLines } : {}),
          ...(maxBudgetCents !== undefined ? { maxBudgetCents } : {}),
          inNetworkCount: qualifiedLocalCount,
          hoursWaited,
          limit: 3,
        })).catch(() => undefined);
        if (ext?.triggered && ext.recs.length > 0 && ext.body) {
          const leakReasons = rt.checkProactiveExternalFallback(memberId, ext.body, ext.publicLinks);
          if (leakReasons.length === 0 && memberGuard.check(ext.body, { exceptOwner: memberId }).length === 0) {
            const sendId = `coldstart:${appId}:${memberId}:${Math.floor(now / DAY)}`;
            rt.registerColdStartLinks(sendId, ext.publicLinks);
            await rt.unitOfWork(() => {
              rt.system(memberId, sendId, ext.body!, "proactive", "external_fallback");
            }).catch(() => {});
            delivered++;
          } else if (leakReasons.length > 0) {
            this.log(`[alert] proactive external fallback blocked by leak guard (${rt.id} ${memberId}): ${leakReasons.join(",")}`);
          }
        }
      }
      if (!minor && (appId === "love" || appId === "friendship") && activePersonas.length > 0 && externalScoutOptIn) {
        const canSource = rt.net.canTriggerExternalSourcingFor(memberId, {
          eligibleLocalPairs: qualifiedLocalCount,
          topScoreScaled: baselineInNetworkScore,
          strongThresholdScaled: route.strongThreshold,
          externalScoutOptIn,
          activeSourcingTickets: openTickets,
        });
        if (canSource) {
          const routed = DEFAULT_MATCHMAKER_REGISTRY.selectPersona({
            city,
            app: appId,
            memberGender,
            targetProspectGender,
            tieBreakSeed: `${appId}:${city}:${memberId}`,
          });
          const persona = (bestProspect ? activePersonas.find(p => p.id === bestProspect!.stored.assignedPersonaId) : undefined)
            ?? (routed ? activePersonas.find(p => p.id === routed.id || p.gender === routed.gender) : undefined)
            ?? activePersonas[0]!;
          const ticketRes = await this.meetup.upsertSourcingTicket(appId, {
            id: `sourcing:${appId}:${city}:${memberId}`,
            appId,
            city,
            memberId,
            assignedPersonaId: persona.id,
            ...(bestProspect ? { prospectId: bestProspect.stored.id, prospectDedupeHash: bestProspect.stored.dedupeHash } : {}),
            state: "member_sparse",
            nowMs: now,
          }).catch(() => undefined);
          if (ticketRes?.ok && bestProspect) {
            await this.meetup.upsertExternalProspect(appId, {
              id: bestProspect.stored.id,
              city: bestProspect.stored.city,
              sourcePlatform: bestProspect.stored.sourcePlatform,
              assignedPersonaId: bestProspect.stored.assignedPersonaId,
              dedupeHash: bestProspect.stored.dedupeHash,
              phoneHash: bestProspect.stored.phoneHash,
              firstName: bestProspect.stored.firstName,
              statedAge: bestProspect.stored.statedAge,
              gender: bestProspect.stored.gender,
              seeks: bestProspect.stored.seeks,
              neighborhood: bestProspect.stored.neighborhood,
              facets: bestProspect.stored.facets,
              consentState: bestProspect.stored.consentState,
              expiresAt: bestProspect.stored.expiresAt,
              incrementRecontactCount: true,
              nowMs: now,
            }).catch(() => {});
          }
        }
      }
    }
    if (appId === "ntwrk") {
      const activeItems = await rt.scoped(tx => listActiveExchangeItemsForCity(tx, city, now, { limit: 100 })).catch(() => []);
      const staleExchangeItems = activeItems.filter(item => now - item.createdAt >= 24 * HOUR);
      const exchangeAdults = new Set<string>();
      const exchangeGapTags = new Set<string>();
      for (const item of staleExchangeItems) {
        const owner = activeMembers.find(m => m.id === item.memberId);
        const ownerAge = owner?.age ?? 0;
        if (!canBeMatched(ownerAge) || isMinor(ownerAge)) continue;
        exchangeAdults.add(item.memberId);
        for (const t of item.tags) exchangeGapTags.add(t);
        const ext = await rt.scoped(tx => this.fallback.fetchRecommendations(tx, {
          appId: "ntwrk",
          memberId: item.memberId as MemberId,
          memberAge: ownerAge,
          city,
          domain: "exchange",
          kind: "ExtClassifiedExchange",
          candidateTags: item.tags,
          category: item.category,
          ...(item.neighborhood ? { memberNeighborhood: item.neighborhood } : {}),
          ...(item.priceCents !== null ? { maxBudgetCents: item.priceCents } : {}),
          inNetworkCount: 0,
          hoursWaited: Math.floor((now - item.createdAt) / HOUR),
          limit: 3,
        })).catch(() => undefined);
        if (ext?.triggered && ext.recs.length > 0 && ext.body) {
          const leakReasons = rt.checkProactiveExternalFallback(item.memberId as MemberId, ext.body, ext.publicLinks);
          if (leakReasons.length === 0) {
            const sendId = `exchange_fallback:${item.id}:${Math.floor(now / DAY)}`;
            rt.registerColdStartLinks(sendId, ext.publicLinks);
            await rt.unitOfWork(() => {
              rt.system(item.memberId as MemberId, sendId, ext.body!, "proactive", "external_fallback");
            }).catch(() => {});
            delivered++;
          }
        }
      }
      if (exchangeAdults.size > 0) {
        await this.emitSupplyGap({
          appId: "ntwrk",
          city,
          domain: "exchange",
          tags: [...exchangeGapTags].sort().slice(0, 8),
          distinctAdults: exchangeAdults.size,
          engagementCount: delivered,
          explicitColdStart: exchangeAdults.size < 5,
          observedAt: now,
        });
      }
    }
    if (waitingAdults > 0) {
      const { domain } = this.fallbackDomainAndKind(appId, false);
      await this.emitSupplyGap({
        appId,
        city,
        domain,
        tags: [...adultGapTags].sort().slice(0, 8),
        distinctAdults: waitingAdults,
        engagementCount: delivered,
        explicitColdStart: adultActiveCount < 5,
        observedAt: now,
      });
    }
    return delivered;
  }

  /**
   * Execute one autonomous external-matchmaker recruiting tick via `ExternalMatchmakerRunner`.
   * Safe default OFF unless `NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS="1"` or `opts.force === true`.
   */
  async runExternalMatchmakerTick(
    opts: RunNetworkExternalMatchmakerTickOptions = {},
  ): Promise<ExternalMatchmakerTickResult> {
    if (opts.allowSyntheticProspectSimulation === true && !isSyntheticProspectSimulationAllowed(this.env)) {
      throw new SyntheticProspectSimulationForbiddenError(
        `Refusing allowSyntheticProspectSimulation outside SIMULATION_MODE="1" (SIMULATION_MODE=${this.env.SIMULATION_MODE ?? "unset"}, PLATFORM_ENV=${this.env.PLATFORM_ENV ?? "undeclared"}, NODE_ENV=${this.env.NODE_ENV ?? "undeclared"}).`,
      );
    }
    if (this.isQuietProactive() && opts.force !== true) {
      return {
        enabled: false,
        ticketsProcessed: 0,
        channelsScouted: [],
        prospectsScouted: 0,
        outreachSent: 0,
        qualifiedCount: 0,
        memberProbedCount: 0,
        warmInvitesSent: 0,
        conversionsRecorded: 0,
        tombstonesCreated: 0,
        blocked: [{ reason: "runner_disabled", timestampMs: this.clock.now() }],
        tickets: [],
        attributions: [],
      };
    }
    if (!this.externalMatchmaker.isEnabled() && opts.force !== true) {
      return this.externalMatchmaker.runTick({ ...opts, requests: opts.requests ?? [] });
    }
    const requests: SparseMemberSourcingRequest[] = opts.requests ? [...opts.requests] : [];
    if (!opts.requests) {
      const appFilter = opts.appIds ? new Set(opts.appIds) : null;
      const cityFilter = opts.cities ? new Set(opts.cities) : null;
      const seenKeys = new Set<string>();

      for (const appId of ["love", "friendship", "ntwrk"] as const) {
        if (appFilter && !appFilter.has(appId)) continue;
        const openTickets = await this.meetup.listSourcingTickets(appId, { state: "member_sparse", limit: 25 }).catch(() => []);
        for (const t of openTickets) {
          if (!isCity(t.city)) continue;
          const city = t.city as City;
          if (cityFilter && !cityFilter.has(city)) continue;
          const rt = this.runtimeFor(appId, city);
          if (!rt) continue;
          const [memberRow] = await rt.scoped(tx => tx<{ name: string | null; age: number | null; home_area: string | null }[]>`
            select m.name, coalesce(a.age, m.age) as age, m.home_area
            from network.members m
            left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
            where m.app_id = ${appId} and m.id = ${t.memberId} and m.account_status = 'active' and not m.opted_out
            limit 1
          `).catch(() => []);
          if (!memberRow) continue;
          const age = Number(memberRow.age ?? 0);
          const facetRows = await rt.scoped(tx => tx<{ tags: string[] | null }[]>`
            select tags from network.facets
            where app_id = ${appId} and member_id = ${t.memberId} and status = 'confirmed'
              and privacy_scope in ('matchable', 'shareable')
          `).catch(() => []);
          const tags = [...new Set(facetRows.flatMap(f => f.tags ?? []).filter(Boolean))].slice(0, 8);
          seenKeys.add(`${appId}:${t.memberId}`);
          requests.push({
            ticketId: t.id,
            appId,
            city,
            memberId: t.memberId as MemberId,
            memberFirstName: memberRow.name ?? undefined,
            memberAge: age,
            neighborhood: memberRow.home_area ?? undefined,
            interests: tags,
            initialState: t.state,
            assignedPersonaId: t.assignedPersonaId,
          });
        }
      }

      for (const rt of this.runtimes.values()) {
        if (appFilter && !appFilter.has(rt.app.id)) continue;
        if (!isCity(rt.city)) continue;
        const city = rt.city as City;
        if (cityFilter && !cityFilter.has(city)) continue;
        const rows = await rt.scoped(tx => tx<{ id: string; name: string | null; age: number | null; home_area: string | null }[]>`
          select m.id, m.name, coalesce(a.age, m.age) as age, m.home_area
          from network.members m
          left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
          where m.app_id = ${rt.app.id}
            and m.home_city = ${city}
            and m.account_status = 'active'
            and not m.opted_out
          order by m.joined_at asc, m.id asc
        `).catch(() => []);
        const adultRows = rows.filter(r => canBeMatched(Number(r.age ?? 0)) && !isMinor(Number(r.age ?? 0)));
        if (adultRows.length === 0 || adultRows.length >= externalDefaultMinInNetwork) continue;
        for (const r of adultRows) {
          const key = `${rt.app.id}:${r.id}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          const facetRows = await rt.scoped(tx => tx<{ tags: string[] | null }[]>`
            select tags from network.facets
            where app_id = ${rt.app.id} and member_id = ${r.id} and status = 'confirmed'
              and privacy_scope in ('matchable', 'shareable')
          `).catch(() => []);
          const tags = [...new Set(facetRows.flatMap(f => f.tags ?? []).filter(Boolean))].slice(0, 8);
          requests.push({
            appId: rt.app.id,
            city,
            memberId: r.id as MemberId,
            memberFirstName: r.name ?? undefined,
            memberAge: Number(r.age ?? 0),
            neighborhood: r.home_area ?? undefined,
            interests: tags,
          });
        }
      }
    }
    return this.externalMatchmaker.runTick({ ...opts, requests });
  }

  private async proposeWarmSharedExternalEventPeers(rt: NetworkRuntime): Promise<number> {
    if (rt.net.quietProactiveEnabled() || !isCity(rt.city)) return 0;
    const now = this.clock.now();
    const groups = await rt.scoped(tx => this.fallback.findWarmSharedExternalEventPeers(tx, {
      appId: rt.app.id,
      city: rt.city as City,
      minPeers: 2,
    })).catch(() => []);
    if (groups.length === 0 || !this.notify) return 0;
    let notified = 0;
    for (const group of groups) {
      const adultMembers = await rt.scoped(tx => tx<{ id: string; person_id: string; age: number | null }[]>`
        select m.id, m.person_id::text as person_id, coalesce(a.age, m.age) as age
        from network.members m
        left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        where m.app_id = ${rt.app.id}
          and m.id = any(${tx.array([...group.memberIds], "TEXT")})
          and m.account_status = 'active'
          and not m.opted_out
          and coalesce(a.age, m.age, 0) >= 18
          and (a.minor_signal_at is null)
      `).catch(() => []);
      if (adultMembers.length < 2) continue;
      for (const m of adultMembers) {
        if (!canBeMatched(m.age ?? 0) || isMinor(m.age ?? 0) || !m.person_id) continue;
        const added = await this.notify.add({
          personId: m.person_id,
          app: rt.app.id,
          eventType: "shared_external_event_peer",
          subjectId: `ext_peer:${group.recId}:${m.id}`,
          urgency: "normal",
          summary: `Another verified adult member in ${rt.city.toUpperCase()} also saved the same upcoming event — queued for reviewed co-attendance intro.`,
          expiresAt: now + 7 * DAY,
        }, now).catch(() => undefined);
        if (added?.created) notified++;
      }
    }
    return notified;
  }

  async sweepCompletedExternalEventInvites(rt: NetworkRuntime): Promise<number> {
    if (rt.net.quietProactiveEnabled()) return 0;
    const now = this.clock.now();
    const candidates = await this.meetup.listCompletedExternalEventPostInviteCandidates(rt.app.id, now, 25).catch(() => []);
    if (candidates.length === 0) return 0;
    let staged = 0;
    const domain = rt.app.domain || `${rt.app.id}.ntwrk.party`;
    for (const c of candidates) {
      if (!c.networkVouched || c.safetyFlag || c.inviteAttempts > 0 || !canBeMatched(c.statedAge) || isMinor(c.statedAge)) continue;
      const inviteUrl = `https://${domain}/join?ref=ext_event_${encodeURIComponent(c.eventId)}`;
      const msg = buildPostEventExternalInviteMessage(
        {
          eventCompleted: true,
          networkFeedbackPositive: c.networkVouched,
          safetyFlag: c.safetyFlag,
          attendeeAge: c.statedAge,
          optedOut: false,
          banned: false,
          alreadyMember: false,
          invitesSent: c.inviteAttempts,
          safeFollowupWindow: true,
        },
        {
          attendeeFirstName: c.firstName || "there",
          anchorFirstName: "Our host",
          eventTitle: c.eventTitle,
          venueName: c.venueName,
          inviteUrl,
        },
      );
      if (!msg.ok) continue;
      const guard = new LeakGuard({ forbidden: [], facts: [], canaries: [], contacts: true, allow: [inviteUrl] });
      if (guard.check(msg.text).length > 0) continue;
      const marked = await this.meetup.markExternalEventRsvpInvited(c.rsvpId, now).catch(() => false);
      if (!marked) continue;
      staged++;
      this.log(`[external-events] post-event invite staged (${rt.app.id} ${c.eventId}:${c.rsvpId})`);
    }
    return staged;
  }

  private async pollMeetupExternalEvents(appId?: AppId): Promise<number> {
    const token = this.env.MEETUP_OAUTH_ACCESS_TOKEN?.trim();
    if (!token) return 0;
    const now = this.clock.now();
    const events = (await this.meetup.listActiveMeetupExternalEvents(now))
      .filter(e => (!appId || e.appId === appId) && !!e.externalEventId);
    let recorded = 0;
    for (const ev of events) {
      const polled = await dispatchMeetupPollRsvps(ev.externalEventId!, token, {
        fetchImpl: this.externalEventFetch,
        allowLiveNetwork: true,
        env: this.env,
        fallbackIso: new Date(now).toISOString(),
      }).catch(() => undefined);
      if (!polled?.ok) continue;
      if (polled.poll.cancelled) {
        await this.sql`
          update platform.external_events
          set status = 'cancelled', updated_at = ${new Date(now)}
          where id = ${ev.id} and status in ('published', 'active')
        `;
        await this.meetup.releaseVenueConcurrentHold(`ext_event:${ev.id}`).catch(() => {});
        await this.notifyExternalEventCancellation(ev, "anchor_drop", now);
        continue;
      }
      for (const rsvp of polled.poll.rsvps) {
        const res = await this.meetup.recordExternalEventRsvp({
          eventId: ev.id,
          externalEventId: ev.externalEventId!,
          platform: "meetup",
          guestExternalId: rsvp.guestExternalId,
          firstName: rsvp.firstName,
          confirmedAdult18Plus: rsvp.confirmedAdult18Plus,
          screeningAnswer: rsvp.screeningAnswerText,
          providerStatus: rsvp.status,
          nowMs: now,
        }).catch(() => undefined);
        if (res?.ok) recorded++;
      }
    }
    return recorded;
  }

  onTick(fn: () => Promise<unknown>) { this.tickListeners.push(fn); }

  private async projectHomeHelpConsent(rt: NetworkRuntime) {
    const consent = this.homeHelpConsent();
    if (this.runtimeFor(rt.app.id) === rt) {
      await stageApprovedHomeHelp(rt, consent, this.clock.now());
      await rt.scoped(tx => reconcileHomeHelpDelivery(tx, consent, rt.app.id));
    }
    await queueReviewedHomeHelp(rt, consent, rt.cities, this.clock.now());
  }

  /** The bias monitor of one network when its last stored report is a week old (or there is none). Returns the new report, if one was made. */
  async weeklyBias(rt: NetworkRuntime, force = false): Promise<StoredBiasReport | undefined> {
    const now = this.clock.now();
    const reportDue = (lastAt: Date | string | null | undefined) =>
      weeklyBiasDue(force, !!lastAt, !force && lastAt ? now - new Date(lastAt).getTime() : 0);
    const [last] = await rt.scoped(tx => tx`select max(at) as at from network.bias_reports where app_id = ${rt.app.id} and network_id = ${rt.id}`);
    if (!reportDue(last?.at)) return undefined;
    const rows = await rt.scoped(tx => tx`select m.id, a.age, m.joined_at, coalesce(array_agg(t) filter (where t like 'appearance:%'), '{}') as tags
      from network.members m join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
      left join network.facets f on f.app_id = m.app_id and f.member_id = m.id and f.status <> 'rejected' and ${automatedFacetPredicate(tx, true)} left join lateral unnest(f.tags) t on true
      where m.app_id = ${rt.app.id} and m.home_city = any(${tx.array([...rt.cities], "TEXT")}) and m.account_status in ('active', 'paused', 'restricted') group by m.id, a.age, m.joined_at order by m.id`) as any[];
    const members: BiasMember[] = rows.map(r => ({ id: r.id, age: r.age, joinedAt: r.joined_at ? new Date(r.joined_at).getTime() : null, tags: r.tags ?? [] }));
    const opportunities = await rt.readState(n => [...n.opps.values()]);
    const loveStanding = await rt.loveStanding();
    const r = biasReport(rt.id, rt.app.id, members, opportunities, now, loveStanding ? { loveStanding } : {});
    const saved = await rt.scoped(async tx => {
      await tx`select pg_advisory_xact_lock(hashtext(${`bias-report-${rt.id}`}))`;
      const [latest] = await tx`select max(at) as at from network.bias_reports where app_id = ${rt.app.id} and network_id = ${rt.id}`;
      if (!reportDue(latest?.at)) return false;
      await tx`insert into network.bias_reports (app_id, id, network_id, at, members, alerts, report)
        values (${rt.app.id}, ${`bias_${rt.id}_${now}`}, ${rt.id}, ${new Date(now)}, ${r.members}, ${r.report.alerts.length}, ${r.report as unknown as Row}::jsonb)`;
      return true;
    });
    if (!saved) return undefined;
    this.log(`[bias] ${rt.id}: ${r.members} adult member(s), ${r.report.alerts.length} alert(s)`);
    for (const line of biasAlerts(r)) this.log(line);
    return r;
  }

  /** The newest stored bias reports of a network (the console's bias panel). */
  async biasReports(rt: NetworkRuntime, limit = 8): Promise<StoredBiasReport[]> {
    const rows = await rt.scoped(tx => tx`select network_id, app_id, at, members, report from network.bias_reports where app_id = ${rt.app.id} and network_id = ${rt.id} order by at desc limit ${limit}`) as any[];
    return rows.map(r => ({ network: r.network_id, app: r.app_id, at: new Date(r.at).getTime(), members: r.members, report: typeof r.report === "string" ? JSON.parse(r.report) : r.report }));
  }

  /** Inbound messages a crash or an error left waiting (platform.inbound): handled once, in order per sender. */
  async inboxTick(): Promise<void> {
    const people = new PgPeopleStore(this.sql);
    const pending = await people.pendingUnderageCleanup(16).catch(() => {
      this.log("[age] underage cleanup scan waits for retry");
      return [];
    });
    for (const personId of pending) await this.finishUnderageCleanup(personId)
      .catch(() => this.log("[age] underage cleanup waits for retry"));
    const n = await this.inbox.drain().catch(e => { this.log(`[inbound] inbox drain failed: ${(e as Error).message}`); return 0; });
    if (n) this.log(`[inbound] ${n} waiting inbound message(s) handled`);
  }

  /** Retention (audit platform-18): expired OTP challenges and sessions, old rate windows and stale text flows. */
  async purge() {
    await sweepPhotos({ photos: this.photos, runtimes: [...this.runtimes.values()], dropRatings: (personId, app) => this.dropRatings(personId, app), log: s => this.log(s), now: () => this.clock.now() })
      .catch(e => this.log(`[purge] photo sweep failed and waits for the next tick: ${(e as Error).message}`));
    for (const app of new Set([...this.runtimes.values()].map(rt => rt.app.id))) {
      await this.profileSuggestions.applyRetention(app, this.clock.now()).catch(e => this.log(`[purge] profile suggestions failed: ${(e as Error).message}`));
    }
    await this.runtimeFor("career")?.scoped(tx => purgeCareerSearchDrafts(tx, this.clock.now()))
      .catch(() => this.log("[purge] Career search draft expiry waits for retry"));
    await this.runtimeFor("career")?.scoped(tx => purgeCareerGigDrafts(tx, this.clock.now()))
      .catch(() => this.log("[purge] Career gig draft expiry waits for retry"));
    await this.runtimeFor("ntwrk")?.scoped(tx => purgeExpiredExchangeItems(tx, this.clock.now()))
      .catch(() => this.log("[purge] Exchange item expiry waits for retry"));
    await purgeExpiredExternalRecCache(this.sql, this.clock.now())
      .catch(() => this.log("[purge] External rec cache expiry waits for retry"));
    const n = await this.people.purge(this.clock.now() - platformKeepMs).catch(e => { this.log(`[purge] failed: ${(e as Error).message}`); return 0; });
    // The inbox keeps handled ids a week (dedupe); the line keeps no counters for an address that is nobody's phone.
    await this.inbox.purge(this.clock.now() - inboxKeepMs).catch(e => this.log(`[purge] inbox failed: ${(e as Error).message}`));
    await this.lineAdapter()?.purge?.().catch(e => { this.log(`[purge] line counters failed: ${(e as Error).message}`); return 0; });
    await this.meetup.purgeExpiredProspects(this.clock.now()).catch(e => this.log(`[purge] expired prospects failed: ${(e as Error).message}`));
    await this.meetup.releaseExpiredVenueHolds(this.clock.now()).catch(e => this.log(`[purge] venue holds failed: ${(e as Error).message}`));
    await purgeExpiredVenueCache(this.sql, this.clock.now()).catch(() => this.log("[purge] expired venue cache waits for retry"));
    await this.runExternalEventT24QuorumHook(this.clock.now()).catch(e => this.log(`[purge] external event T-24h sweep failed: ${(e as Error).message}`));
    await this.reconcileAges().catch(e => this.log(`[purge] age reconcile failed: ${(e as Error).message}`));
    if (n) this.log(`[purge] removed ${n} expired platform row(s)`);
    return n;
  }

  private externalEventsEnabled(): boolean {
    const flag = this.env.NETWORK_EXTERNAL_EVENTS?.trim().toLowerCase();
    return flag !== "0" && flag !== "false" && flag !== "off";
  }

  private async notifyExternalEventCancellation(
    event: { id: string; appId: AppId; title: string; startAt: number },
    reason: "anchor_drop" | "low_quorum",
    atMs: number,
    explicitMemberIds?: readonly string[],
  ): Promise<number> {
    const notify = this.notify;
    if (!notify) return 0;
    const rt = this.runtimeFor(event.appId);
    if (!rt) return 0;
    const memberIds = explicitMemberIds
      ? [...new Set(explicitMemberIds)]
      : await this.meetup.listConfirmedExternalEventParticipants(event.appId, event.id).catch(() => []);
    if (memberIds.length === 0) return 0;
    let sent = 0;
    for (const memberId of memberIds) {
      const added = await rt.scoped(async tx => {
        const [member] = await tx<{ person_id: string }[]>`select enrollment.person_id::text as person_id
          from network.members member
          join platform.memberships enrollment
            on enrollment.app_id = member.app_id and enrollment.member_id = member.id and enrollment.person_id = member.person_id
          where member.app_id = ${event.appId} and member.id = ${memberId}
            and member.account_status <> 'removed' and enrollment.state <> 'removed'
          for share of enrollment`;
        if (!member) return;
        const notice = {
          personId: member.person_id,
          app: event.appId,
          eventType: "external_event_quorum_cancel",
          subjectId: `ext_quorum:${event.id}`,
          urgency: "urgent" as const,
          summary: formatAnchorOrQuorumCancel(reason, { activity: event.title }),
          expiresAt: event.startAt,
        };
        return notify.add(notice, atMs, tx);
      }).catch(() => this.log(`[external-events] cancel notice waits for retry (${event.id}:${memberId})`));
      if (added?.created) sent++;
    }
    return sent;
  }

  async runExternalEventT24QuorumHook(now = this.clock.now()): Promise<{ checked: number; cancelledNoAnchor: string[]; cancelledLowQuorum: string[]; kept: string[] }> {
    if (!this.externalEventsEnabled()) return { checked: 0, cancelledNoAnchor: [], cancelledLowQuorum: [], kept: [] };
    const swept = await this.meetup.sweepExternalEventT24Quorum(now, tx => this.accountsFor(tx));
    for (const id of swept.cancelledNoAnchor) this.log(`[external-events] T-24h quorum check ${id} -> cancel_no_anchor`);
    for (const id of swept.cancelledLowQuorum) this.log(`[external-events] T-24h quorum check ${id} -> cancel_low_quorum`);

    const newlyCancelled = [...new Set([...swept.cancelledNoAnchor, ...swept.cancelledLowQuorum])];
    if (newlyCancelled.length > 0) {
      const lumaKey = this.env.LUMA_API_KEY?.trim();
      const meetupToken = this.env.MEETUP_OAUTH_ACCESS_TOKEN?.trim();
      const extRows = await this.sql<{ id: string; platform: string; external_event_id: string | null }[]>`
        select id, platform, external_event_id from platform.external_events
        where id in ${this.sql(newlyCancelled)} and external_event_id is not null
      `.catch(() => []);
      for (const row of extRows) {
        if (!row.external_event_id) continue;
        if (row.platform === "luma" && lumaKey) {
          await dispatchLumaCancelEvent({
            apiKey: lumaKey,
            eventId: row.external_event_id,
            env: this.env,
            fetchFn: this.externalEventFetch,
            allowLiveNetwork: true,
          }).catch(() => {});
        } else if (row.platform === "meetup" && meetupToken) {
          await dispatchMeetupCancelEvent({
            accessToken: meetupToken,
            eventId: row.external_event_id,
            env: this.env,
            fetchFn: this.externalEventFetch,
            allowLiveNetwork: true,
          }).catch(() => {});
        }
      }
    }

    if (!this.notify) return swept;

    const events = await this.sql<{
      id: string; app_id: string; title: string; anchor_member_id: string | null; start_at: Date; updated_at: Date;
      status: "cancelled_no_anchor" | "cancelled_low_quorum";
    }[]>`select id, app_id, title, anchor_member_id, start_at, updated_at, status from platform.external_events
      where status in ('cancelled_no_anchor', 'cancelled_low_quorum')
        and start_at > ${new Date(now)}
      order by start_at, id`;
    for (const event of events) {
      if (!isAppId(event.app_id)) continue;
      const reason = event.status === "cancelled_no_anchor" ? "anchor_drop" : "low_quorum";
      await this.notifyExternalEventCancellation(
        { id: event.id, appId: event.app_id, title: event.title, startAt: event.start_at.getTime() },
        reason,
        event.updated_at.getTime(),
      );
    }
    return swept;
  }

  private async reconcileAges() {
    const due = new Map<string, { lowest: number; phoneHash: string | null }>();
    for (const r of await this.sql`select distinct p.id, p.lowest_age, p.phone_hash from platform.photos ph join platform.people p on p.id = ph.person_id
      where ph.deleted_at is null and p.lowest_age < 18` as any[]) due.set(r.id, { lowest: r.lowest_age, phoneHash: r.phone_hash });
    for (const app of new Set([...this.runtimes.values()].map(rt => rt.app.id))) {
      const rows = await this.runtimeFor(app)!.scoped(tx => tx`select distinct p.id, p.lowest_age, p.phone_hash from network.members m join platform.people p on p.id = m.person_id
        where m.app_id = ${app} and m.account_status <> 'removed' and p.lowest_age < 18 and (m.age is null or m.age > p.lowest_age)`) as any[];
      for (const r of rows) due.set(r.id, { lowest: r.lowest_age, phoneHash: r.phone_hash });
    }
    const now = this.clock.now();
    for (const [personId, { lowest, phoneHash }] of due) {
      const current = effectiveAgeAt(await this.people.ageStanding(personId, phoneHash), now);
      if (current != null && canBeMatched(current)) continue;
      await this.ageLowered(personId, current ?? lowest);
    }
  }

  /** A unit of work on The Network (the first network). */
  unitOfWork<T>(fn: (n: NetworkRuntime["net"]) => Promise<T> | T): Promise<T> { return this.main.unitOfWork(fn); }

  // ------------------------------------------------------------------ the person cap (RuntimeHost)
  /**
   * The proactive sends of a batch that would take a person over the daily cap across every app
   * (PRD 40.3), checked at send time. The count is a platform counter (platform.person_sends) taken by
   * platform.person_cap_take (SECURITY DEFINER, migration 0007) under one lock for every app: two
   * networks that deliver at once cannot both pass the cap, and the network_service role (one app per
   * transaction) still counts every app. It returns the refused ids only. Members the platform does
   * not know (no person_id) have only their app's own limits.
   */
  async capRefused(rt: NetworkRuntime, batch: Outbound[]): Promise<Set<string>> {
    const pro = batch.filter(b => b.proactive || b.kind === "proactive");
    if (!this.cap || !pro.length) return new Set();
    const now = this.clock.now();
    const sends = pro.map(b => ({ id: b.id, member: b.memberId }));
    const rows = await this.sql`select * from platform.person_cap_take(${rt.app.id}, ${sends}::jsonb, ${new Date(now - DAY)}, ${new Date(now)}, ${this.cap}) as id`;
    const out = new Set((rows as any[]).map(r => r.id as string));
    for (const id of out) this.log(`[cap] person cap (${this.cap}/day) holds a proactive send ${id} (${rt.id})`);
    return out;
  }

  /** Release the cap slots of sends the adapter refused (migration 0012). */
  async capRelease(ids: string[]): Promise<void> {
    if (!this.cap || !ids.length) return;
    await this.sql`select platform.person_cap_release(${this.sql.array(ids, "TEXT")})`.catch(e => this.log(`[cap] release failed: ${(e as Error).message}`));
  }

  // ------------------------------------------------------------------ the single inbox (packages/notify)
  /**
   * RuntimeHost.delivered: the member-facing sends that went out become inbox items, already
   * delivered, so the person's assistant can show them (MCP get_updates) and nothing texts them again.
   * Members with no person (from before the platform) are skipped.
   */
  async delivered(rt: NetworkRuntime, sent: Outbound[]): Promise<void> {
    if (!this.notify) return;
    const items = sent.filter(b => networkTextCanProduceInboxItem(b.system === true, b.type ?? ""));
    if (!items.length) return;
    const ids = [...new Set(items.map(b => b.memberId))];
    const rows = await rt.scoped(tx => tx`select id, person_id from network.members where app_id = ${rt.app.id} and person_id is not null and id in ${tx(ids)}`);
    const person = new Map((rows as any[]).map(r => [r.id as string, r.person_id as string]));
    for (const b of items) {
      const personId = person.get(b.memberId);
      if (!personId) continue;
      const deliveryId = `net:${b.id}`;
      // A previous projection may have used just the opportunity as its subject.
      const projection = networkTextProjection(!!await this.notify.store.getDelivery(deliveryId), !!b.oppId);
      if (projection === "SkipRecordedText") continue;
      const subjectId = projection === "ProjectOpportunityText" ? `${b.oppId}#${b.id}` : b.id;
      await this.notify.recordSent(
        { personId, app: rt.app.id, eventType: b.type!, subjectId, urgency: b.proactive ? "normal" : "requested", summary: this.inboxSummary(rt, b) },
        { deliveryId, channel: "imessage", countsTowardCap: b.proactive || b.kind === "proactive", sentAt: b.acceptedAt ?? b.ts },
      );
    }
  }

  private inboxSummary(rt: NetworkRuntime, b: Outbound): string {
    const body = b.body.trim();
    if (b.type !== "venue_pivot") return body.slice(0, networkTextSummaryLimit) || "An update from the Network.";
    const address = rt.net.publicMeetupVenueAddress(b.oppId, body);
    if (!address) return body.slice(0, networkTextSummaryLimit) || "An update from the Network.";
    return body.split(` (${address})`).join("").split(address).join(" ").replace(/\s+/g, " ").trim().slice(0, networkTextSummaryLimit) || "An update from the Network.";
  }

  async updatesFor(
    personId: string,
    app: AppId,
    surface: Surface,
    token: string | undefined,
    passesLeakGate: (summary: string) => boolean,
    feedback?: ExternalFeedbackInput,
  ): Promise<PublicUpdate[]> {
    if (feedback && feedback.recId && feedback.action) {
      const m = await this.people.getMembership(personId, app);
      const rt = m && await this.runtimeOfMember(app, m.memberId);
      if (m && rt) {
        const phoneHashes = await this.people.phoneHashesOf(personId).catch(() => []);
        const standing = await this.people.ageStanding(personId, phoneHashes[0] ?? null);
        const age = effectiveAgeAt(standing, this.clock.now()) ?? 0;
        await rt.scoped(tx => this.fallback.recordVerifiedMemberFeedback(tx, {
          appId: app,
          memberId: m.memberId as MemberId,
          memberAge: age,
          recId: feedback.recId,
          action: feedback.action,
        })).catch(e => this.log(`[fallback] feedback record failed: ${(e as Error).message}`));
      }
    }
    if (!this.notify) return [];
    const items = await this.notify.readUpdates(personId, surface, this.clock.now(), token, {
      app,
      ...this.gatedUpdateRead(items => this.sql.begin(async tx => {
        await tx`select set_config('app.app_id',${app},true)`;
        return this.inboxUpdateOutcomes(tx, personId, app, items, summary => passesLeakGate(summary));
      })),
    });
    return items.map(i => ({ summary: i.summary, at: new Date(i.createdAt).toISOString(), kind: i.eventType }));
  }

  private gatedUpdateRead(outcomesOf: (items: InboxItem[]) => Promise<Map<string, ConnectorUpdateOutcome>>) {
    let outcomes = new Map<string, ConnectorUpdateOutcome>();
    return {
      visible: async (items: InboxItem[]) => {
        outcomes = await outcomesOf(items);
        return items.filter(item => outcomes.get(item.id) === "InboxUpdateShown");
      },
      withheld: (items: InboxItem[]) => items.filter(item => { const outcome = outcomes.get(item.id); return !!outcome && !connectorUpdateMarkedSeen(outcome); }),
    };
  }

  private async currentInboxUpdates(tx: SQL, personId: string, app: AppId, items: InboxItem[]): Promise<{ shown: InboxItem[]; retired: InboxItem[] }> {
    const outcomes = await this.inboxUpdateOutcomes(tx, personId, app, items, passesOutputGate);
    return {
      shown: items.filter(item => outcomes.get(item.id) === "InboxUpdateShown"),
      retired: items.filter(item => outcomes.get(item.id) === "InboxUpdateRetired"),
    };
  }

  private async inboxUpdateOutcomes(tx: SQL, personId: string, app: AppId, items: InboxItem[], passesLeakGate: (summary: string) => boolean): Promise<Map<string, ConnectorUpdateOutcome>> {
    if (!items.length) return new Map();
    const now = this.clock.now();
    await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
    const subjects = items.map(item => {
      const messageId = item.deliveryId?.startsWith("net:") ? item.deliveryId.slice(4) : undefined;
      const suffix = messageId ? `#${messageId}` : undefined;
      let opportunityId: string | null = null;
      if (suffix && item.subjectId !== messageId) {
        opportunityId = item.subjectId.endsWith(suffix) ? item.subjectId.slice(0, -suffix.length) : item.subjectId;
      }
      return { id: item.id, subject_id: item.subjectId, opportunity_id: opportunityId,
        message_id: messageId === item.subjectId ? messageId : null };
    });
    const rows = await tx<{ id: string; state: string | null; bound: boolean; opportunity_id: string | null }[]>`select subject.id, opportunity.state, opportunity.id as opportunity_id,
      (subject.opportunity_id is not null or message.opportunity_id is not null or opportunity.id is not null) as bound
      from jsonb_to_recordset(${subjects}::jsonb) as subject(id text, subject_id text, opportunity_id text, message_id text)
      left join network.messages message on message.app_id=${app} and message.id=subject.message_id and message.direction='outbound'
        and exists (select 1 from network.members member where member.app_id=${app} and member.id=message.member_id and member.person_id=${personId}::uuid)
      left join network.opportunities opportunity on opportunity.app_id=${app}
        and opportunity.id=coalesce(subject.opportunity_id, message.opportunity_id, subject.subject_id)`;
    const [reader] = await tx<AgeRow[]>`select a.age as matching_age, ((m.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not a.signup_age_observed) as age_missing, ${birthColumns(tx)}
      from network.members m
      join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
      left join platform.people p on p.id=m.person_id
      where m.app_id=${app} and m.person_id=${personId}::uuid`;
    const readerMatchable = !!reader && canBeMatched(effectiveAgeOf(reader, now));
    const teen = new Map<string, { status: StoredTeenStatus; minor: boolean }>();
    for (const id of new Set(rows.map(row => row.opportunity_id).filter((x): x is string => !!x))) {
      const roster = await tx<{ member_id: string }[]>`select distinct member_id from network.participations where app_id=${app} and opportunity_id=${id} order by member_id`;
      teen.set(id, await storedTeenStatus(tx, app, id, now, roster.map(r => r.member_id)));
    }
    const facts = new Map(rows.map(row => [row.id, row]));
    const unsafeUnboundForMinor = (item: InboxItem): boolean => {
      if (/^(?:ext_|ev_ext_|mm_|luma_|meetup_|partiful_)/i.test(item.subjectId)) return true;
      if (/external|matchmaker|prospect|dating|romance/i.test(item.eventType)) return true;
      return /\b(?:18\+|21\+|adults?[- ]only|over (?:18|21)|luma|partiful|meetup\.com|open crowd|external (?:guests?|attendees?|crowd|event)|cocktail bar|wine bar|nightclub|brewery|pub crawl|speakeasy|dive bar|sports bar|bar only|dating|date match)\b/i.test(item.summary);
    };
    return new Map(items.map(item => {
      const row = facts.get(item.id);
      const stillCurrent = !!row && inboxOpportunityAllowsUpdate(row.bound, row.state !== null, row.state ?? "");
      const { status, minor } = (row?.opportunity_id ? teen.get(row.opportunity_id) : undefined) ?? { status: "unmarked", minor: false };
      const readerAgeAllowed = status === "current" || (readerMatchable && (status === "adult" || (status === "unmarked" && !minor)));
      if (!row?.bound && !readerMatchable) {
        if (isLoveDomain(app)) return [item.id, "InboxUpdateWithheld"];
        if (unsafeUnboundForMinor(item)) return [item.id, "InboxUpdateRetired"];
      }
      return [item.id, connectorUpdateOutcome(stillCurrent, readerAgeAllowed, !!row?.bound, passesLeakGate(item.summary))];
    }));
  }

  /** A shared line spans current own memberships. A dedicated line retains its app boundary. */
  private async currentThreadUpdates(tx: SQL, e164: string, personId: string, route: Route, items: InboxItem[]) {
    const accounts = this.accountsFor(tx);
    const owned = items.filter(item => item.personId === personId);
    const visible = new Set<string>();
    const obsolete = new Set<string>();
    for (const app of [...new Set(owned.map(item => item.app))].sort()) {
      if (!isAppId(app) || !appAllowsInboxItem(!route.shared, app === route.app)) continue;
      const binding = await accounts.activeMembership(this.apps[app], { e164, personId });
      if (!binding) continue;
      await tx`select set_config('app.app_id',${app},true)`;
      const [active] = await tx`select id from network.members where app_id=${app} and id=${binding.membership.memberId}
        and person_id=${personId} and account_status='active' and not opted_out`;
      if (!mayShowThreadUpdate(route.shared, app === route.app, !!active)) continue;
      const inApp = owned.filter(item => item.app === app);
      const current = await this.currentInboxUpdates(tx, personId, app, inApp);
      for (const item of current.shown) visible.add(item.id);
      for (const item of current.retired) obsolete.add(item.id);
    }
    await tx`select set_config('app.app_id',${route.app},true)`;
    return { visible: items.filter(item => visible.has(item.id)), obsolete: [...obsolete] };
  }

  private threadUpdatesTurn(rt: NetworkRuntime, memberId: MemberId, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string, route: Route): Promise<InboundOutcome> {
    return rt.unitOfWork(async () => {
      if (!this.notify || !rt.signedMemberTurn(memberId, rowId)) return "inbox_updates" as const;
      rt.unit.memberCommand = async tx => {
        const e164 = normalizePhone(ev.from);
        if (!e164) return;
        const binding = await memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164 });
        if (!binding?.member) return;
        const personId = binding.person.id;
        const now = this.clock.now();
        const store = new PgNotifyStore(tx);
        const channel = ev.transport === "sms" ? "sms" : "imessage";
        const notifier = new Notifier(store, { get: async () => undefined }, this.notify!.cfg);
        await notifier.threadReply(personId, channel, now);
        const { visible, obsolete } = await this.currentThreadUpdates(tx, e164, personId, route, await store.unseen(personId, now));
        const unread = await unpreviewedThreadUpdates(tx, store, e164, personId, visible);
        const page = unread.slice(0, threadUpdatePageSize);
        const seen = new Set(await store.markSeen(personId, channel, now, [...obsolete, ...page.map(item => item.id)]));
        const shown = page.filter(item => seen.has(item.id));
        const remaining = unread.length - page.length;
        const id = threadUpdateReplyId(this.threadUpdatesTurnHash(rowId, personId), shown, remaining);
        rt.unit.atomicReply = "inbox_updates";
        rt.collectedMemberReply(memberId, id, threadUpdateBody(shown, remaining), "inbox_updates");
      };
      return "inbox_updates" as const;
    });
  }

  private threadUpdatesTurnHash(rowId: string, personId: string): string {
    return keyedHash(this.hashKey, `thread-updates:${rowId}:${personId}`).slice(0, 32);
  }

  private async threadUpdatesReplyCurrent(input: TurnRequest, reply: Extract<TurnResponse, { outcome: "handled" }>): Promise<boolean> {
    const memberId = reply.memberId;
    const rt = reply.app && memberId ? await this.runtimeOfMember(reply.app, memberId) : undefined;
    if (!rt || !memberId || !threadUpdateRequested(input.text) || reply.replies.length !== 1 || reply.replyIds?.length !== 1) return false;
    const route = await this.route({ ...input, kind: "message", chatId: input.from, isGroup: false, mediaUrls: [] }, input.app);
    if (!route.shared && route.app !== rt.app.id) return false;
    return rt.scoped(async tx => {
      const binding = await memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from });
      if (!binding?.member) return false;
      const personId = binding.person.id;
      const receipt = threadUpdateReceipt(reply.replyIds![0]!, this.threadUpdatesTurnHash(`in:${input.channel}:${input.messageId}`, personId));
      if (!receipt) return false;
      const now = this.clock.now();
      const rows = await new PgNotifyStore(tx).getItems(receipt.ids);
      const live = rows.filter(item => item.expiresAt === undefined || item.expiresAt > now);
      const { visible } = await this.currentThreadUpdates(tx, input.from, personId, { ...route, app: rt.app.id }, live);
      return visible.length === receipt.ids.length && threadUpdateBody(visible, receipt.remaining) === reply.replies[0];
    });
  }

  /** An assistant connected (OAuth grant) or disconnected (revoked) for a person: the surface signal. */
  async assistantLinked(personId: string, surface: Surface, active: boolean): Promise<void> {
    await this.notify?.setActive(personId, surface, active);
  }

  /** The notify recipient of a person: their first live member with an address on a running network (The Network first). */
  private async notifyRecipient(personId: string): Promise<Recipient | undefined> {
    const validChannels = new Set<Channel>(["imessage", "sms", "telegram"]);
    const validSurfaces = new Set<Surface>(["imessage", "sms", "telegram", "chatgpt", "claude", "grok", "local_agent", "web"]);
    const now = this.clock.now();
    const signals = this.notify ? await this.notify.store.signals(personId).catch(() => []) : [];
    const localAgentActive = hasActiveLocalAgent(signals, now);
    const rts = [...this.runtimes.values()].sort((a, b) => Number(b.app.id === "ntwrk") - Number(a.app.id === "ntwrk"));
    for (const rt of rts) {
      const rows = await rt.scoped(tx => tx<{
        id: MemberId; time_zone: string | null; prefs: Record<string, unknown> | null;
        participation_state: string | null; participation_window: unknown;
      }[]>`select member.id,city.tz as time_zone,member.prefs,member.participation_state,member.participation_window
        from network.members member left join platform.cities city on city.id=member.home_city
        where member.app_id=${rt.app.id} and member.person_id=${personId} and not member.opted_out`);
      for (const r of rows) {
        const to = rt.addressOf(r.id);
        if (!to) continue;
        this.notifyTargets.set(personId, { rt, memberId: r.id });
        const rawPrefs = r.prefs && typeof r.prefs === "object" ? r.prefs : {};
        const nested = rawPrefs.surfacePrefs && typeof rawPrefs.surfacePrefs === "object" ? rawPrefs.surfacePrefs as Record<string, unknown> : undefined;
        const rawChannel = nested?.channel ?? rawPrefs.notifyChannel ?? rawPrefs.channel;
        const channel: Channel = typeof rawChannel === "string" && validChannels.has(rawChannel as Channel) ? (rawChannel as Channel) : "imessage";
        const rawExplicit = nested?.explicit ?? rawPrefs.explicitSurface ?? rawPrefs.notifySurface;
        const storedExplicit: Surface | undefined = typeof rawExplicit === "string" && validSurfaces.has(rawExplicit as Surface) ? (rawExplicit as Surface) : undefined;
        const explicit: Surface | undefined = storedExplicit ?? (localAgentActive ? "local_agent" : undefined);
        const prefs: SurfacePrefs = explicit ? { channel, explicit } : { channel };
        const participation = effectiveParticipation({
          participation_state: (r.participation_state ?? "normal") as "normal" | "paused" | "quiet" | "receiving",
          participation_window: r.participation_window,
        }, now);
        const paused = participation.state === "paused";
        const suppressProactiveForLocalAgent = explicit === "local_agent" || (localAgentActive && storedExplicit === undefined);
        return {
          personId,
          to,
          timeZone: resolveTimeZone(r.time_zone ?? undefined, rt.city) ?? "America/New_York",
          quietHours: parseSavedQuietHours(rawPrefs.quietHours),
          prefs,
          proactiveAllowed: !paused && !suppressProactiveForLocalAgent && !rt.net.quietProactiveEnabled(),
        };
      }
    }
    return undefined;
  }

  /**
   * The notify scheduler's own texts go out as a unit of work on the member's network, so delivery
   * applies the platform consent ledger, the member's opt-out and the person cap like every other send.
   */
  private notifySink(store: NotifyStore): OutboundSink {
    return {
      commit: async (plan, record, weeklyCap) => {
        const target = this.notifyTargets.get(plan.personId);
        if (!target) return false;
        const { rt, memberId } = target;
        const { deliveryId, to, text, personId } = plan;
        const kind = plan.countsTowardCap ? "proactive" : "transactional";
        const stageMessage = () => rt.system(memberId, deliveryId, text, kind, "notify");
        if (!(store instanceof PgNotifyStore) || store.sql !== this.sql) {
          if (!await store.recordDelivery(record, weeklyCap)) return false;
          await rt.unitOfWork(stageMessage);
          return true;
        }

        let recorded = false;
        await rt.unitOfWork(() => {
          rt.unit.memberCommand = async tx => {
            if (rt.addressOf(memberId) !== to) return;
            const [person] = await tx`select id from platform.people
              where id = ${personId}::uuid and deleted_at is null and phone_hash = ${this.phoneKey(to)} for update`;
            if (!person) return;
            const [member] = await tx`select member.id from network.members member
              join platform.memberships enrollment on enrollment.app_id = member.app_id
                and enrollment.member_id = member.id and enrollment.person_id = member.person_id
              join platform.phone_identities phone on phone.person_id = member.person_id
                and phone.e164 = ${to} and phone.hold is null
              where member.app_id = ${rt.app.id} and member.id = ${memberId} and member.person_id = ${personId}::uuid
                and not member.opted_out and member.account_status not in ('removed', 'invited')
                and enrollment.state not in ('removed', 'invited')
              for update of member for share of enrollment, phone`;
            if (!member) return;
            recorded = await store.recordDeliveryIn(tx, record, weeklyCap);
            if (recorded) stageMessage();
          };
          rt.unit.completeAction = async tx => {
            if (!recorded) return;
            const [message] = await tx`select 1 from network.messages where app_id = ${rt.app.id}
              and id = ${deliveryId} and member_id = ${memberId} and type = 'notify'`;
            if (!message) throw new Error("The notification message was not persisted");
            if (rt.adapter.enqueue) {
              const [outbound] = await tx`select 1 from platform.outbound
                where app_id = ${rt.app.id} and id = ${deliveryId} and member_id = ${memberId}`;
              if (!outbound) throw new Error("The notification outbox row was not persisted");
            }
          };
        });
        return recorded;
      },
    };
  }

  /** Send-time authorization for a queued notification, including after a restart. */
  async notificationCurrent(id: string): Promise<boolean> {
    return this.notify ? this.notify.stillNeeded(id, this.clock.now()) : false;
  }

  notificationHandoffUrl(id: string, body: string): Promise<string | undefined> {
    return this.notify?.queuedDigestHandoffUrl(id, body) ?? Promise.resolve(undefined);
  }

  setNotificationClaimSurfaces(lookup: NonNullable<NetworkService["notificationClaimSurfaces"]>): void {
    this.notificationClaimSurfaces = lookup;
  }

  async notificationClaimCurrent(tx: SQL, row: QueueRow): Promise<boolean> {
    if (!this.notify || !row.memberId) return false;
    const phoneKey = this.phoneKey(row.to);
    // The queue already holds the person and network member locks. Bind the destination to their verified phone.
    const [owner] = await tx<{ id: string }[]>`select person.id::text as id from network.members member
      join platform.people person on person.id=member.person_id and person.deleted_at is null and person.phone_hash=${phoneKey}
      join platform.phone_identities phone on phone.person_id=person.id and phone.e164=${row.to} and phone.hold is null
      where member.app_id=${row.app} and member.id=${row.memberId} for share of phone`;
    if (!owner) return false;
    const store = new PgNotifyStore(tx);
    return this.notify.queuedDigestClaimCurrent({ id: row.id, personId: owner.id, text: row.text }, () => this.clock.now(), {
      getDelivery: id => store.getDelivery(id, true),
      getItems: ids => store.getItems(ids, true),
    }, async (personId, app) => {
      if (!this.notificationClaimSurfaces) return [];
      const [membership] = await tx`select 1 from platform.memberships where person_id=${personId}::uuid and app_id=${app}
        and state in ('active','onboarding') and review is null and left_at is null for share`;
      if (!membership || await new PgPeopleStore(tx).isBanned(phoneKey, personId)) return [];
      // A shared line may send from another app. The grant must cover the digest's app.
      return this.notificationClaimSurfaces(tx, personId, phoneKey, app);
    });
  }

  /** Once per tick: close stale delivery outcomes, then send what the inbox has due. */
  async notifyTick(): Promise<void> {
    if (!this.notify) return;
    const now = this.clock.now();
    await this.notify.sweep(now);
    await this.notify.dispatch(now, this.notifySink(this.notify.store));
  }

  async consentRefused(rt: NetworkRuntime, batch: Outbound[]): Promise<Set<string>> {
    const out = new Set<string>();
    const byPhone = new Map<string, Outbound[]>();
    for (const b of batch) {
      if (b.kind === "compliance") continue;
      const e164 = normalizePhone(b.to ?? rt.addressOf(b.memberId));
      if (e164) byPhone.set(e164, [...(byPhone.get(e164) ?? []), b]);
    }
    for (const [e164, sends] of byPhone) {
      // A number that deleted everything stays suppressed until the person opts in again (platform-15).
      const suppressed = await this.people.isSuppressed(this.phoneKey(e164));
      // A banned number or person gets nothing but compliance texts, on every app (PRD 40.5).
      const banned = !suppressed && (await this.people.isBanned(this.phoneKey(e164), (await this.people.findPhone(e164))?.personId ?? null));
      if (banned) { for (const b of sends) out.add(b.id); this.log(`[ban] ${sends.length} send(s) to a banned number refused (${rt.id})`); continue; }
      if (!suppressed && resolveConsent(await this.people.lastConsent(e164, rt.app.id)) !== "opted_out") continue;
      for (const b of sends) out.add(b.id);
      this.log(`[consent] ${sends.length} send(s) to an opted-out number refused (${rt.id})`);
    }
    return out;
  }

  // ------------------------------------------------------------------ members from the platform
  /**
   * The network member for an active membership: a network.members row (app, member id, person id,
   * first name, age) and what the person gave at join (neighborhood, interests). The phone stays in
   * platform.phone_identities. Written with app.app_id set (migration 0004).
   */
  async createMember(rt: NetworkRuntime, m: Membership, info: { age: number; recordedAge: number | null; firstName: string; homeCity?: string; neighborhood?: string; interests?: string[]; zip?: string }, invitation?: { tx: SQL; referral?: ReferralJoin; verifiedRecipientHash?: string }) {
    const at = this.clock.now();
    const now = new Date(at);
    const homeCity = info.homeCity ?? homeCityOf(m.profile.homeCity) ?? rt.city;
    // The app's categories (packs.ts): love is love and only for adults; career is work; friendship is social and hobby.
    const prefs = { ...rt.wiring.prefs(info.age), quietHours: [21, 9], formats: ["one_to_one", "small_group", "event"], maxTravelMinutes: 45, onlyWhenAsked: false };
    const referral = invitation?.referral;
    const write = async (tx: SQL) => {
      if (!await new PgPeopleStore(tx).enrollmentOwnerAllowed(tx, m.personId, undefined, undefined, at)) return false;
      if (referral && !await this.invitationOwner(tx, rt.app, referral.inviterMemberId)) throw new InvitationUnavailable();
      await tx`insert into network.members (app_id, id, person_id, name, home_city, home_area, account_status, age, prefs, joined_at, invited_by)
        values (${rt.app.id}, ${m.memberId}, ${m.personId}, ${info.firstName}, ${homeCity}, ${info.neighborhood ?? null}, 'active', ${info.recordedAge}, ${prefs}::jsonb, ${now}, ${referral?.inviterMemberId ?? null})
        on conflict (id) do update set person_id = excluded.person_id, name = excluded.name, home_city = excluded.home_city, home_area = excluded.home_area,
          account_status = 'active', age = excluded.age, joined_at = excluded.joined_at, opted_out = false,
          invited_by = coalesce(excluded.invited_by, network.members.invited_by)`;
      if (referral) await consumeMemberInvitation(tx, rt.app.id, referral, m.memberId, at, invitation?.verifiedRecipientHash);
      if (info.neighborhood || info.homeCity) await tx`insert into network.presence (app_id, member_id, city, type, areas) values (${rt.app.id}, ${m.memberId}, ${homeCity}, 'home', ${tx.array(info.neighborhood ? [info.neighborhood] : [], "TEXT")})`;
      // love dates by distance from a zip (a coarse cell; agent_private, never shown).
      if (info.zip && isLoveDomain(rt.app.id)) {
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
          values (${rt.app.id}, ${`${m.memberId}:join:zip`}, ${m.memberId}, 'fact', ${info.zip}, ${tx.array([`love:zip:${info.zip}`], "TEXT")}, 'agent_private', 'said', 'web_join', 0.9, 'confirmed', ${now})
          on conflict (id) do nothing`;
      }
      for (const tag of info.interests ?? []) {
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
          values (${rt.app.id}, ${`${m.memberId}:join:${tag}`}, ${m.memberId}, 'interest', ${tag}, ${tx.array([tag], "TEXT")}, 'matchable', 'said', 'web_join', 0.8, 'confirmed', ${now})
          on conflict (id) do nothing`;
      }
      if (this.vouching.isEnabled()) {
        const [personRow] = await tx<{ phone_hash: string | null }[]>`
          select phone_hash from platform.people where id = ${m.personId}::uuid and deleted_at is null`;
        if (personRow?.phone_hash) {
          await this.vouching.bindPendingVouchesForPerson(m.personId, personRow.phone_hash, at, tx).catch(err => {
            this.log(`[vouching] bindPendingVouches skipped (${rt.id}): ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      }
      return true;
    };
    if (!(invitation ? await write(invitation.tx) : await rt.scoped(write))) return false;
    const turn = this.inboundTurn();
    if (turn) {
      // spec/textEnrollment.md, "A current Network member's answer controls other-app enrollment"
      const sameApp = turn.app === rt.app.id;
      const samePerson = sameApp && (await this.accounts.personFor(turn.from))?.id === m.personId;
      if (bindTextJoinMember(sameApp, samePerson)) turn.memberId = m.memberId;
    }
    return true;
  }

  /** The platform hooks: a join creates the network member and sends the welcome; stop, forget and export reach the network. */
  private hooks(): AccountHooks {
    return {
      findInvitation: (app, token, at, verifiedPhone) => this.referralFor(app, token, at, verifiedPhone),
      onJoin: (ctx: JoinHookContext) => this.joined(ctx),
      onProvisionExtraMembership: (ctx: ExtraDomainProvisionContext) => this.provisionBackingMembership({
        membership: ctx.membership,
        personId: ctx.person.id,
        e164: ctx.e164,
        consentSource: "web_form_extra_domain",
        consentAt: ctx.at,
        age: ctx.age,
        recordedAge: ctx.recordedAge,
        firstName: ctx.firstName,
        homeCity: ctx.homeCity,
      }),
      onPausePrimaryMembership: ctx => this.pauseBackingMembership(ctx.membership, ctx.at),
      onJoinAttribution: (ctx: JoinAttributionContext) => this.recordJoinAttribution(ctx),
      hasActiveSafetyHold: personId => this.personHasRuntimeHold(personId),
      memberExists: async ctx => (await this.runtimeFor(ctx.app.id)?.scoped(tx => tx`select 1 from network.members where app_id=${ctx.app.id} and id=${ctx.memberId} and account_status not in ('invited','removed')`) ?? []).length > 0,
      commitReferredJoin: ctx => this.commitReferredJoin(ctx),
      commitBrowserSignup: (ctx, consent) => this.commitBrowserSignup(ctx, consent),
      commitExistingBrowserBirth: (ctx, at) => this.commitExistingBrowserBirth(ctx, at),
      onStop: ctx => this.stopped(ctx.app, ctx.personId, "global"),
      onForget: async (ctx, reason) => {
        if (reason === "account_erasure" && ctx.e164) {
          await recordBridgeSuppressionDigest(this.sql, this.env, {
            channel: "phone",
            rawContact: ctx.e164,
            source: "network",
            reason: "deleted",
            permanent: true,
            phoneHash: this.phoneKey(ctx.e164),
            atMs: this.clock.now(),
          }).catch(() => {});
        }
        const endsAccess = forgetEndsAppAccess(reason === "join_failed");
        if (endsAccess && !(await this.personBanned(ctx.personId))) await this.photos.deleteFor(ctx.personId, ctx.app.id);
        await this.forget(ctx.app, ctx.memberId, reason === "leave" ? ctx.personId : undefined);
        if (endsAccess) for (const f of this.forgetListeners) await f(ctx);
      },
      onEraseAccount: async personId => {
        await this.connectedSources.erasePerson(personId).catch(e => this.log(`[connected-sources] erase failed: ${(e as Error).message}`));
        if (this.trajectoryWriter) {
          await this.trajectoryWriter.shredPerson(personId).catch(e => this.log(`[trajectory] shred failed: ${(e as Error).message}`));
        }
        for (const erase of this.accountEraseListeners) await erase(personId);
      },
      onExport: ctx => this.exportMember(ctx),
      onAgeLowered: ctx => this.ageLowered(ctx.personId, ctx.age),
      // The ages the Network itself would record from the text (statedAge uses the same rule).
      // spec/siteEnrollment.md, "The approved profile reaches onboarding and its stated age counts"
      profileAges: text => {
        const stated = agesStated(text);
        return [{ age: stated.explicit, explicit: true }, { age: stated.age, explicit: false }]
          .filter((a): a is { age: number; explicit: boolean } => a.age !== undefined && profileAgeCounts(a.explicit, false, canBeMatched(a.age)))
          .map(a => a.age);
      },
    };
  }

  private async ageLowered(personId: string, age: number) {
    if (!canBeMatched(age)) {
      await this.photoRelay.endFor(personId);
      await this.photos.deleteFor(personId);
      await this.dropRatings(personId);
      if (this.trajectoryWriter) {
        await this.trajectoryWriter.shredPerson(personId).catch(e => this.log(`[trajectory] shred failed: ${(e as Error).message}`));
      }
      await this.sql`delete from platform.member_work_modes where person_id = ${personId}::uuid`
        .catch(e => this.log(`[age-lowered] member_work_modes cleanup failed: ${(e as Error).message}`));
      for (const m of await this.people.memberships(personId)) {
        const lanesPrefs = m.profile?.lanesPreferences;
        if (lanesPrefs && typeof lanesPrefs === "object" && !Array.isArray(lanesPrefs)) {
          const lp = lanesPrefs as Record<string, unknown>;
          const safePublicTags = Array.isArray(lp.publicTags)
            ? lp.publicTags.filter((tagId): tagId is string => {
                if (typeof tagId !== "string") return false;
                const node = TAG_BY_ID.get(tagId);
                return !!node && node.teenAllowed && node.allAgesSafe && !node.adultSubstance && !node.sensitive && !isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet]);
              })
            : undefined;
          const nextProfile = { ...m.profile };
          if (safePublicTags && safePublicTags.length > 0 && m.app !== "love" && m.app !== "career") {
            nextProfile.lanesPreferences = { publicTags: safePublicTags };
          } else {
            delete nextProfile.lanesPreferences;
          }
          await this.people.putMembership({ ...m, profile: nextProfile })
            .catch(e => this.log(`[age-lowered] membership profile cleanup failed (${m.app}): ${(e as Error).message}`));
        }
        const rt = this.runtimeFor(m.app);
        if (!rt) continue;
        this.fallback.clearMemberSession(m.app, m.memberId as MemberId);
        await rt.scoped(async tx => {
          if (m.app === "love" || m.app === "career") {
            await tx`delete from network.entity_tags where app_id = ${m.app} and member_id = ${m.memberId}`;
          } else {
            const rows = await tx<{ tag_id: string; polarity: string }[]>`select tag_id, polarity from network.entity_tags where app_id = ${m.app} and member_id = ${m.memberId}`;
            for (const row of rows) {
              const node = TAG_BY_ID.get(row.tag_id);
              if (!node || !node.teenAllowed || !node.allAgesSafe || node.adultSubstance || node.sensitive || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet])) {
                await tx`delete from network.entity_tags where app_id = ${m.app} and member_id = ${m.memberId} and tag_id = ${row.tag_id} and polarity = ${row.polarity}`;
              }
            }
          }
          await tx`delete from network.career_gig_drafts where app_id = ${m.app} and member_id = ${m.memberId}`;
          await tx`delete from network.career_gig_outcomes where app_id = ${m.app} and (poster_id = ${m.memberId} or worker_id = ${m.memberId}) and scam_flagged = false`;
          await tx`delete from network.exchange_items where app_id = ${m.app} and member_id = ${m.memberId}`;
          await tx`delete from network.external_rec_feedback where app_id = ${m.app} and member_id = ${m.memberId} and (domain <> 'friendship' or provider <> 'municipal_opendata')`;
        }).catch(e => this.log(`[age-lowered] member data cleanup failed (${m.app}): ${(e as Error).message}`));
      }
    }
    if (confirmedUnderage(age)) return this.finishUnderageCleanup(personId);
    const recordedAge = (await this.people.getPerson(personId))?.lowestAge;
    if (recordedAge == null) return;
    for (const m of await this.people.memberships(personId)) {
      const rt = this.runtimeFor(m.app);
      if (!rt || m.state === "removed") continue;
      await rt.scoped(tx => tx`update network.members set age = least(coalesce(age, ${recordedAge}), ${recordedAge}) where app_id = ${m.app} and id = ${m.memberId}`);
    }
  }

  private async finishUnderageCleanup(personId: string): Promise<void> {
    const at = this.clock.now();
    await this.sql`delete from platform.member_work_modes where person_id = ${personId}::uuid`.catch(() => {});
    const memberships = await new PgPeopleStore(this.sql).beginUnderageCleanup(personId, at);
    if (!memberships.length) return;
    await this.photos.deleteFor(personId);
    await this.dropRatings(personId);
    if (this.trajectoryWriter) {
      await this.trajectoryWriter.shredPerson(personId).catch(e => this.log(`[trajectory] shred failed: ${(e as Error).message}`));
    }
    for (const erase of this.accountEraseListeners) await erase(personId);
    for (const membership of memberships) {
      this.fallback.clearMemberSession(membership.app, membership.memberId as MemberId);
      if (!this.runtimeFor(membership.app)) continue;
      await this.forget(this.apps[membership.app], membership.memberId as MemberId);
      await this.people.forgetMembership(personId, membership.app, at, membership.memberId);
    }
  }

  private async recordJoinAttribution(ctx: JoinAttributionContext): Promise<void> {
    const person = await this.people.getPerson(ctx.personId).catch(() => undefined);
    if (person?.lowestAge !== undefined && !canJoin(person.lowestAge)) return;
    if (this.signupAttributionTableExists === undefined) {
      try {
        const [row] = await this.sql<{ ok: boolean }[]>`select to_regclass('platform.signup_attribution') is not null as ok`;
        this.signupAttributionTableExists = row?.ok === true;
      } catch {
        this.signupAttributionTableExists = false;
      }
    }
    if (!this.signupAttributionTableExists) return;
    const appId: AppId = typeof ctx.app === "string" ? ctx.app : ctx.app.id;
    const validSurfaces = new Set(["web", "agent_skill", "sms", "mcp_oauth", "referral", "unknown"]);
    const rawSurface = ctx.attribution.entrySurface ?? "web";
    const entrySurface = validSurfaces.has(rawSurface) ? rawSurface : "unknown";
    const clip = (v: string | undefined | null, max = 128) => {
      if (typeof v !== "string") return null;
      const trimmed = v.trim();
      return trimmed ? trimmed.slice(0, max) : null;
    };
    const qrCode = clip(ctx.attribution.qrCode ?? (ctx.attribution as { qrBatch?: string }).qrBatch);
    const at = new Date(Number.isFinite(ctx.at) ? ctx.at : this.clock.now());
    await this.sql`insert into platform.signup_attribution (
        app_id, member_id, person_id, is_adult_verified,
        utm_source, utm_medium, utm_campaign, utm_content,
        qr_code, mc_code, desire_lane, entry_surface, landing_path, attributed_at
      ) values (
        ${appId}, ${ctx.memberId}, ${ctx.personId}::uuid, ${ctx.isAdultVerified},
        ${clip(ctx.attribution.utmSource)}, ${clip(ctx.attribution.utmMedium)}, ${clip(ctx.attribution.utmCampaign)}, ${clip(ctx.attribution.utmContent)},
        ${qrCode}, ${clip(ctx.attribution.mcCode)}, ${clip(ctx.attribution.desireLane)}, ${entrySurface}, ${clip(ctx.attribution.landingPath, 256)}, ${at}
      )
      on conflict (app_id, member_id) do update set
        is_adult_verified = excluded.is_adult_verified,
        utm_source = coalesce(excluded.utm_source, platform.signup_attribution.utm_source),
        utm_medium = coalesce(excluded.utm_medium, platform.signup_attribution.utm_medium),
        utm_campaign = coalesce(excluded.utm_campaign, platform.signup_attribution.utm_campaign),
        utm_content = coalesce(excluded.utm_content, platform.signup_attribution.utm_content),
        qr_code = coalesce(excluded.qr_code, platform.signup_attribution.qr_code),
        mc_code = coalesce(excluded.mc_code, platform.signup_attribution.mc_code),
        desire_lane = coalesce(excluded.desire_lane, platform.signup_attribution.desire_lane),
        entry_surface = excluded.entry_surface,
        landing_path = coalesce(excluded.landing_path, platform.signup_attribution.landing_path)`
      .catch(e => this.log(`[attribution] failed to record signup attribution (${appId}): ${(e as Error).message}`));
  }

  private async convertExternalOnJoin(rt: NetworkRuntime, e164: string, memberId: MemberId, age: number): Promise<void> {
    if (!canBeMatched(age) || isMinor(age)) return;
    const phoneHash = this.accounts.phoneHash(e164);
    const now = this.clock.now();
    const email = rt.emailOf(memberId);
    const contactHashes: string[] = [];
    if (email) {
      const normalizedEmail = email.trim().toLowerCase();
      contactHashes.push(createHash("sha256").update(`email:${normalizedEmail}`).digest("hex"));
      const hashKey = this.env.PLATFORM_HASH_KEY?.trim();
      if (hashKey) {
        contactHashes.push(createHmac("sha256", hashKey).update(`email:${normalizedEmail}`).digest("hex"));
      }
    }
    if (isCareerDomain(rt.app.id)) {
      const careerConv = await this.meetup.convertCareerExternalReferral(phoneHash, memberId, now, contactHashes).catch(() => undefined);
      if (careerConv && careerConv.convertedReferralIds.length > 0) {
        this.log(`[conversion] career:${memberId} referrals=${careerConv.convertedReferralIds.length}`);
      }
      return;
    }
    const conv = await this.meetup.convertExternalProspectByPhoneHash(phoneHash, memberId, rt.app.id, now, contactHashes).catch(() => undefined);
    if (!conv) return;
    if (conv.convertedProspectIds.length || conv.closedTicketIds.length || conv.matchedEvents.length) {
      this.log(`[conversion] ${rt.app.id}:${memberId} prospects=${conv.convertedProspectIds.length} tickets=${conv.closedTicketIds.length} events=${conv.matchedEvents.length}`);
    }
    const notify = this.notify;
    const summary = "Someone we scouted for your match request just joined the Network and is queued for review.";
    for (const waiting of conv.waitingMembers) {
      const targetRt = this.runtimeFor(waiting.appId);
      if (!targetRt || waiting.memberId === memberId) continue;
      const proposalId = `ext_conv:${waiting.ticketId}`;
      const category = waiting.appId === "love" ? "romance" : "social";
      if (waiting.appId === rt.app.id && isCity(targetRt.city)) {
        await targetRt.unitOfWork(net => {
          if (net.opps.has(proposalId)) return;
          net.submitProposal({
            id: proposalId,
            kind: "intro",
            participants: [waiting.memberId as MemberId, memberId],
            alternates: [],
            objective: "Priority match with newly joined scouted prospect",
            category,
            city: targetRt.city as City,
            window: { start: now, end: now + 7 * DAY },
            score: 0.85,
            components: {
              fit: 0.85,
              mutualBenefit: 0.85,
              warmPath: 0.7,
              novelty: 0.8,
              timingFit: 0.85,
              activationCost: 0.1,
              interruptionCost: 0.1,
              load: 0,
              repetition: 0,
              socialRisk: 0,
              confidence: 0.85,
            },
            exploration: false,
            explanations: {
              [waiting.memberId]: "Scouted match candidate just joined",
              [memberId]: "Waiting member matched your profile",
            },
            generator: "external_prospect_conversion",
            createdAt: now,
          });
        }).catch(() => {});
      }
      if (!notify) {
        if (!targetRt.net.quietProactiveEnabled()) {
          await targetRt.unitOfWork(() => {
            targetRt.system(waiting.memberId as MemberId, proposalId, summary, "proactive", "external_prospect_converted");
          }).catch(() => {});
        }
        continue;
      }
      await targetRt.scoped(async tx => {
        // Queue a priority reviewed intro request for the waiting member (still subject to review judge).
        const reqId = `req:ext_conv:${waiting.ticketId}:${memberId}`.slice(0, 120);
        const nowDate = new Date(now);
        await tx`
          insert into network.requests (
            app_id, id, member_id, kind, category, desire_id, outcome, tries, created_at, updated_at
          ) values (
            ${waiting.appId},
            ${reqId},
            ${waiting.memberId},
            'people',
            'external_prospect_converted',
            null,
            null,
            0,
            ${nowDate},
            ${nowDate}
          )
          on conflict (id) do nothing
        `.catch(() => {});
        if (!notify) return;
        const [row] = await tx<{ person_id: string }[]>`
          select enrollment.person_id::text as person_id
          from network.members member
          join platform.memberships enrollment
            on enrollment.app_id = member.app_id and enrollment.member_id = member.id and enrollment.person_id = member.person_id
          where member.app_id = ${waiting.appId} and member.id = ${waiting.memberId}
            and member.account_status <> 'removed' and enrollment.state <> 'removed'
        `;
        if (!row) return;
        const notice = {
          personId: row.person_id,
          app: waiting.appId,
          eventType: "external_prospect_converted",
          subjectId: proposalId,
          urgency: "normal" as const,
          summary,
          expiresAt: now + 7 * DAY,
        };
        await notify.add(notice, now, tx);
      }).catch(() => {});
    }
  }

  getRecentSupplyGapSignals(): readonly SupplyGapPocketSignal[] {
    return [...this.recentSupplyGapSignals];
  }
  private async joined(ctx: JoinHookContext) {
    const rt = this.runtimeForHome(ctx.app.id, ctx.input.homeCity ?? this.runtimeFor(ctx.app.id)?.city ?? "");
    if (!rt) throw new Error(`no network runs for ${ctx.app.id}`);
    if (ctx.membership.state !== "active") return;
    if (!await this.createMember(rt, ctx.membership, { ...ctx.input, age: ctx.age, recordedAge: ctx.recordedAge })) throw new JoinReviewRequired();
    await this.convertExternalOnJoin(rt, ctx.e164, ctx.membership.memberId as MemberId, ctx.age);
    await this.welcomeBrowserJoin(rt, ctx);
  }

  private async commitBrowserSignup(ctx: JoinHookContext & { signupBirth: SignupBirth }, consent: ConsentEvent) {
    const rt = this.runtimeForHome(ctx.app.id, ctx.input.homeCity ?? this.runtimeFor(ctx.app.id)?.city ?? "");
    if (!rt || ctx.membership.state !== "active") throw new JoinReviewRequired();
    await rt.scoped(async tx => {
      const store = new PgPeopleStore(tx);
      const phoneHash = this.accounts.phoneHash(ctx.e164);
      if (!await store.admitMembership(ctx.membership, consent, phoneHash, ctx.session ?? null, tx)) throw new JoinReviewRequired();
      if (!await this.createMember(rt, ctx.membership, { ...ctx.input, age: ctx.age, recordedAge: ctx.recordedAge }, { tx })) throw new JoinReviewRequired();
      if (!await store.saveSignupBirth(ctx.membership, ctx.e164, phoneHash, ctx.signupBirth, consent.at, tx)) throw new JoinReviewRequired();
      if (!canBeMatched(ctx.age)) await this.removeMinorMediaForSignup(tx, ctx.person.id);
    });
    await this.convertExternalOnJoin(rt, ctx.e164, ctx.membership.memberId as MemberId, ctx.age);
    await this.welcomeBrowserJoin(rt, ctx).catch(() => this.log(`[join] browser welcome waits for inbound (${rt.id})`));
  }

  private async commitExistingBrowserBirth(ctx: JoinHookContext & { signupBirth: SignupBirth }, at: number) {
    const rt = this.runtimeFor(ctx.app.id);
    if (!rt) return false;
    return rt.scoped(async tx => {
      const saved = await new PgPeopleStore(tx).saveSignupBirth(ctx.membership, ctx.e164, this.accounts.phoneHash(ctx.e164), ctx.signupBirth, at, tx);
      if (saved && !canBeMatched(ctx.age)) await this.removeMinorMediaForSignup(tx, ctx.person.id);
      return saved;
    });
  }

  private async removeMinorMediaForSignup(tx: SQL, personId: string) {
    await this.photos.deleteFor(personId, undefined, true);
    await this.dropRatings(personId);
    await this.photoRelay.endFor(personId, tx);
  }

  private async welcomeBrowserJoin(rt: NetworkRuntime, ctx: JoinHookContext) {
    await rt.unitOfWork(n => { n.welcomeJoined(ctx.membership.memberId); });
    await this.learnJoinProfile(rt, ctx.person.id, ctx.e164, ctx.membership);
  }

  /**
   * The approved profile that came with the join (the agent's `about`, with the home area and ZIP, as
   * stored on the membership), given once to the welcomed member as profile input from their own agent
   * (submitProfile): the Network learns it with its usual rules. The join already counted any age the
   * text states (Accounts.statedJoinAge). A failure here never undoes the join: the member exists and
   * has the welcome, so the member gives the missing fields in the conversation.
   */
  // spec/siteEnrollment.md, "The approved profile reaches onboarding and its stated age counts"
  private async learnJoinProfile(
    rt: NetworkRuntime,
    personId: string,
    e164: string,
    membership: Membership,
    options: { allowOnboardingReply?: boolean } = {},
  ): Promise<void> {
    const field = (key: "about" | "neighborhood" | "zip") => {
      const value = membership.profile[key];
      return typeof value === "string" ? value : undefined;
    };
    const text = joinProfileText({ about: field("about"), neighborhood: field("neighborhood"), zip: field("zip") });
    if (!text) return;
    await this.submitProfile(personId, rt.app.id, e164, text, { allowOnboardingReply: options.allowOnboardingReply ?? true })
      .catch(e => this.log(`[join] profile not learned (${rt.id}): ${(e as Error).message}`));
  }

  private async commitReferredJoin(ctx: JoinHookContext & { referral: EnrollmentReferral }): Promise<void> {
    const browserHome = publicSignupUsesBrowser(ctx.app.id) ? this.runtimeFor(ctx.app.id)?.city : undefined;
    const rt = this.runtimeForHome(ctx.app.id, ctx.input.homeCity ?? browserHome ?? "");
    const at = ctx.membership.joinedAt;
    if (!rt || ctx.membership.state !== "active" || at === null) throw new InvitationUnavailable();
    const referral = ctx.referral;
    const memberReferral = "inviterMemberId" in referral ? referral : undefined;
    // A verified person can already exist. The active membership, consent and referral are one outcome.
    await rt.scoped(async tx => {
      const accounts = this.accountsFor(tx);
      if (!await new PgPeopleStore(tx).enrollmentOwnerAllowed(tx, ctx.person.id, ctx.e164, accounts.phoneHash(ctx.e164), this.clock.now())) {
        throw new JoinReviewRequired();
      }
      const verifiedRecipientHash = memberReferral ? await this.expectedInvitationBinding(tx, ctx.app.id, memberReferral.tokenHash, ctx.e164) : undefined;
      if (!memberReferral && !await this.invitationRecipientMayRedeem(tx, ctx.app.id, ctx.e164)) throw new InvitationUnavailable();
      if (memberReferral && verifiedRecipientHash === undefined) await accounts.store.unsuppress(accounts.phoneHash(ctx.e164));
      await accounts.store.putMembership(ctx.membership);
      await accounts.store.addConsent({ e164: ctx.e164, app: ctx.app.id, state: "opted_in", source: "web_form", wording: ctx.app.consent.text, wordingVersion: ctx.app.consent.version, at });
      await accounts.store.attachPerson(ctx.e164, ctx.person.id, ctx.session ?? null, at);
      if (!await this.createMember(rt, ctx.membership, { ...ctx.input, age: ctx.age, recordedAge: ctx.recordedAge }, { tx, referral: memberReferral, verifiedRecipientHash })) throw new JoinReviewRequired();
      if ("kind" in referral) {
        await this.seedInvitations.consume(tx, {app: ctx.app.id, referral, e164: ctx.e164, memberId: ctx.membership.memberId});
      }
      if (ctx.signupBirth) {
        if (!await new PgPeopleStore(tx).saveSignupBirth(ctx.membership, ctx.e164, accounts.phoneHash(ctx.e164), ctx.signupBirth, at, tx)) throw new JoinReviewRequired();
        if (!canBeMatched(ctx.age)) await this.removeMinorMediaForSignup(tx, ctx.person.id);
      }
    });
    await this.convertExternalOnJoin(rt, ctx.e164, ctx.membership.memberId as MemberId, ctx.age);
    // The token is consumed and attribution is durable. A failed welcome can retry independently,
    // and the joined profile follows whichever call sends the welcome.
    const project = memberReferral ? this.projectInvitationJoin(rt, ctx.membership.memberId) : this.projectSeedWelcome(rt, ctx.membership.memberId);
    await project.catch(() => this.log(`[invite] joined projection waits for retry (${rt.id})`));
  }

  private async projectSeedWelcome(rt: NetworkRuntime, memberId: MemberId): Promise<void> {
    const app = rt.app.id;
    const welcomed = await rt.unitOfWork(async net => {
      const [pending] = await rt.scoped(tx => tx<{home_city: string}[]>`select m.home_city from platform.seed_invitation_attributions a
        join network.members m on m.app_id=a.app_id and m.id=a.member_id
        where a.app_id=${app} and a.member_id=${memberId} and a.welcome_projected_at is null`);
      if (!pending || !projectInvitationWelcome(true, this.runtimeForHome(app, pending.home_city) === rt, false)) return false;
      net.welcomeJoined(memberId);
      rt.unit.memberCommand = async tx => {
        const rows = await tx`update platform.seed_invitation_attributions set welcome_projected_at=${new Date(this.clock.now())}
          where app_id=${app} and member_id=${memberId} and welcome_projected_at is null returning member_id`;
        if (rows.length !== 1) throw new InvitationUnavailable();
      };
      return true;
    });
    if (welcomed) await this.learnWelcomedProfile(rt, memberId);
  }

  /**
   * The joined profile follows the call that sent the welcome (also a later recovery). The welcome
   * is recorded once (welcome_projected_at), so the profile is learned once. Both welcome paths
   * share one limit: when the unit commits the welcome and then fails, recovery finds the welcome
   * recorded and does not learn the profile.
   */
  // spec/siteEnrollment.md, "The approved profile reaches onboarding and its stated age counts"
  private async learnWelcomedProfile(rt: NetworkRuntime, memberId: MemberId): Promise<void> {
    try {
      const [invitee] = await rt.scoped(tx => tx`select m.person_id, ph.e164 from network.members m join platform.phone_identities ph on ph.person_id=m.person_id
        where m.app_id=${rt.app.id} and m.id=${memberId}`);
      const membership = invitee && await this.people.getMembership(invitee.person_id as string, rt.app.id);
      if (invitee && membership?.memberId === memberId) await this.learnJoinProfile(rt, invitee.person_id as string, invitee.e164 as string, membership);
    } catch (e) {
      this.log(`[invite] joined profile not learned (${rt.id}): ${(e as Error).message}`);
    }
  }

  private async recoverSeedInvitationJoins(rt: NetworkRuntime): Promise<void> {
    const app = rt.app.id;
    const cities = rt.cities;
    if (!cities.length) return;
    const pending = await rt.scoped(tx => tx<{member_id: string}[]>`select a.member_id from platform.seed_invitation_attributions a
      join network.members m on m.app_id=a.app_id and m.id=a.member_id
      where a.app_id=${app} and a.welcome_projected_at is null and m.home_city in ${tx(cities)}
      order by a.redeemed_at,a.member_id limit 20`);
    for (const row of pending) await this.projectSeedWelcome(rt, row.member_id);
  }

  private async projectInvitationJoin(rt: NetworkRuntime, memberId: MemberId): Promise<void> {
    const projected = await rt.unitOfWork(async net => {
      const app = rt.app.id;
      const [pending] = await rt.scoped(tx => tx`select i.token_hash,i.inviter_member_id,i.welcome_projected_at,
          v.home_city as inviter_home,m.home_city as invitee_home
        from platform.member_invitations i join network.members m on m.app_id=i.app_id and m.id=i.redeemed_member_id and m.invited_by=i.inviter_member_id
        join network.members v on v.app_id=i.app_id and v.id=i.inviter_member_id
        where i.app_id=${app} and i.redeemed_member_id=${memberId}`);
      if (!pending || !projectInvitationWelcome(true, this.runtimeForHome(app, pending.invitee_home as string) === rt, !!pending.welcome_projected_at)) return;
      const inviterRuntime = this.runtimeForHome(app, pending.inviter_home as string);
      const localNotice = inviterRuntime === rt;
      net.welcomeJoined(memberId, localNotice ? pending.inviter_member_id as MemberId : undefined);
      rt.unit.memberCommand = async tx => {
        const at = new Date(this.clock.now());
        const rows = await tx`update platform.member_invitations set welcome_projected_at=${at},
          projected_at=case when ${localNotice} then ${at} else projected_at end
          where app_id=${app} and token_hash=${pending.token_hash as string} and welcome_projected_at is null returning token_hash`;
        if (rows.length !== 1) throw new InvitationUnavailable();
      };
      return { remote: localNotice ? undefined : inviterRuntime };
    });
    if (!projected) return;
    await this.learnWelcomedProfile(rt, memberId);
    if (projected.remote) await this.projectInvitationNotice(projected.remote, memberId);
  }

  private async projectInvitationNotice(rt: NetworkRuntime, inviteeId: MemberId): Promise<void> {
    await rt.unitOfWork(async net => {
      const app = rt.app.id;
      const [pending] = await rt.scoped(tx => tx`select i.token_hash,i.inviter_member_id,i.redeemed_at,i.welcome_projected_at,i.projected_at,v.home_city
        from platform.member_invitations i join network.members v on v.app_id=i.app_id and v.id=i.inviter_member_id
        join network.members m on m.app_id=i.app_id and m.id=i.redeemed_member_id and m.invited_by=v.id
        where i.app_id=${app} and i.redeemed_member_id=${inviteeId}`);
      if (!pending || !projectRemoteInvitationNotice(true, this.runtimeForHome(app, pending.home_city as string) === rt, !!pending.welcome_projected_at, !!pending.projected_at)) return;
      net.announceVerifiedInviteJoin(pending.inviter_member_id as MemberId, inviteeId, new Date(pending.redeemed_at as Date | string).getTime());
      rt.unit.memberCommand = async tx => {
        const rows = await tx`update platform.member_invitations set projected_at=${new Date(this.clock.now())}
          where app_id=${app} and token_hash=${pending.token_hash as string} and welcome_projected_at is not null and projected_at is null returning token_hash`;
        if (rows.length !== 1) throw new InvitationUnavailable();
      };
    });
  }

  private async recoverInvitationJoins(rt: NetworkRuntime): Promise<void> {
    const app = rt.app.id;
    const cities = rt.cities;
    const pending = await rt.scoped(tx => tx`select i.redeemed_member_id,i.welcome_projected_at from platform.member_invitations i
      join network.members m on m.app_id=i.app_id and m.id=i.redeemed_member_id
      join network.members v on v.app_id=i.app_id and v.id=i.inviter_member_id
      where i.app_id=${app} and i.redeemed_at is not null and i.projected_at is null
        and ((i.welcome_projected_at is null and m.home_city in ${tx(cities)}) or (i.welcome_projected_at is not null and v.home_city in ${tx(cities)}))
      order by i.redeemed_at, i.token_hash limit 20`);
    for (const row of pending) {
      const memberId = row.redeemed_member_id as string;
      const projection = row.welcome_projected_at ? this.projectInvitationNotice(rt, memberId) : this.projectInvitationJoin(rt, memberId);
      await projection.catch(() => this.log(`[invite] joined projection waits for retry (${rt.id})`));
    }
  }

  async replayStop(app: AppInfo, personId: string) { await this.stopped(app, personId, "app"); }

  /**
   * Opt the person's members out (this app, or every app for a global stop): the membership reads
   * "paused" (GET /api/me shows it; START on the app's line makes it active again), and the Network
   * drops the member from open opportunities.
   */
  private async stopped(app: AppInfo, personId: string, scope: StopScope, skip?: { rt: NetworkRuntime; memberId: MemberId }, e164?: string) {
    const ms = (await this.people.memberships(personId)).filter(m => m.state !== "removed" && m.state !== "invited" && (scope === "global" || m.app === app.id));
    for (const m of ms) {
      if (e164 && (await this.accounts.optedIn(m.app, e164))) continue;
      if (m.state === "active") await this.people.putMembership({ ...m, state: "paused" });
      const rt = await this.runtimeOfMember(m.app, m.memberId);
      if (!rt || (skip && skip.rt === rt && skip.memberId === m.memberId)) continue;
      await rt.unitOfWork(async n => {
        await n.onInbound({ id: `stop:${m.memberId}:${this.clock.now()}`, memberId: m.memberId, body: "STOP", ts: this.clock.now(), channel: "imessage", keyword: "STOP" });
        rt.unit.optOut.set(m.memberId, true);
      });
    }
  }

  /**
   * Run `fn` after a person leaves an app or deletes everything (once per app), with the person's phone.
   * The backend uses it to revoke the MCP server's OAuth grants of that app (packages/mcp revokeAllFor).
   */
  onForget(fn: (ctx: MemberHookContext) => Promise<unknown> | unknown) { this.forgetListeners.push(fn); }

  onEraseAccount(fn: (personId: string) => Promise<unknown> | unknown) { this.accountEraseListeners.push(fn); }
  onBan(fn: (phoneHashes: readonly string[]) => Promise<unknown> | unknown) { this.banListeners.push(fn); }
  eraseHooksRegistered(): boolean { return this.accountEraseListeners.length > 0; }

  async handleExternalEventAnchorDrop(appId: AppId, memberId: MemberId) {
    const at = this.clock.now();
    const outcomes = await this.meetup.handleExternalEventAnchorDrop(appId, memberId, at).catch(() => []);
    for (const outcome of outcomes) {
      if (outcome.action === "cancelled_no_anchor") {
        await this.notifyExternalEventCancellation(
          { id: outcome.eventId, appId, title: outcome.title, startAt: outcome.startAt },
          "anchor_drop",
          at,
          outcome.participantIds,
        );
      }
    }
    return outcomes;
  }

  private async forget(app: AppInfo, memberId: MemberId, ordinaryLeavePersonId?: string) {
    const rt = await this.runtimeOfMember(app.id, memberId) ?? this.runtimeFor(app.id);
    if (!rt) return;
    await this.handleExternalEventAnchorDrop(app.id, memberId);
    let quarantineReason: string | undefined;
    const at = this.clock.now();
    await rt.unitOfWork(async n => {
      const carriesHold = carryTrustHoldOnAppLeave(ordinaryLeavePersonId !== undefined, n.trust.level(memberId));
      const reports = n.reportRestrictionsForLeave(memberId, ordinaryLeavePersonId !== undefined);
      if (ordinaryLeavePersonId && (carriesHold || reports.length)) {
        const existingHold = await rt.scoped(tx => currentStaffHold(tx, app.id, ordinaryLeavePersonId));
        rt.unit.memberCommand = async tx => {
          if (carriesHold) await recordCarriedTrustHold(tx, app.id, memberId, ordinaryLeavePersonId, at);
          if (reports.length) await carryReportRestrictions(tx, { app: app.id, runtime: rt.id }, memberId, ordinaryLeavePersonId, reports);
        };
        if (existingHold.local === null) {
          quarantineReason = carriesHold ? "trust_hold_carryover" : "report_restriction_carryover";
        }
      }
      n.forgetMember(memberId);
      rt.unit.forget.add(memberId);
    });
    if (ordinaryLeavePersonId && quarantineReason) {
      await this.accounts.recordSafetyQuarantine(ordinaryLeavePersonId, quarantineReason, app.id, null, at);
    }
  }

  /** spec/accountPrivacy.md, "An export includes the member's own facts and photo metadata" */
  private async exportMember({ app, memberId, personId }: MemberHookContext) {
    const a = app.id;
    const rt = this.runtimeFor(a);
    if (!rt) return null;
    const data = await rt.scoped(async tx => {
      const [member] = await tx`select id, name, home_city, home_area, age, account_status, opted_out, joined_at from network.members
        where app_id=${a} and id=${memberId} and person_id=${personId}::uuid and account_status<>'removed'`;
      const includeGatherings = memberExportGatheringsAllowed(a, !!member);
      if (!member) return null;
      const records = await tx<{ kind: string; value: string; tags: string[]; provenance: string; source: string | null; status: string; valid_from: Date; privacy_scope: string }[]>
        `select kind, value, tags, provenance, source, status, valid_from, privacy_scope from network.facets
          where app_id=${a} and member_id=${memberId} order by id`;
      const facets = records.filter(facet => memberExportFacetAllowed(facet.privacy_scope, facet.status, facet.provenance, facet.source ?? "",
        facet.tags.some(tag => tag.startsWith(APPEARANCE_PREFIX))))
        .map(({ kind, value, tags, provenance, status, valid_from }) => ({ kind, value, tags, provenance, status, valid_from }));
      const intents = await tx`select objective, category, status, created_at from network.intents
        where app_id=${a} and member_id=${memberId} order by created_at, id`;
      const presence = await tx`select city, type, areas from network.presence where app_id=${a} and member_id=${memberId}`;
      const messages = await tx`select direction, body, ts from network.messages where app_id=${a} and member_id=${memberId} order by ts, id`;
      const opportunities = await tx`select o.id, o.kind, o.state, o.created_at, o.meeting_at, p.role from network.participations p
        join network.opportunities o on o.app_id=p.app_id and o.id=p.opportunity_id
        where p.app_id=${a} and p.member_id=${memberId} order by o.created_at, o.id`;
      const gatherings = includeGatherings ? await tx<{
        gathering_id: string; revision: number; venue_name: string; starts_at: Date; ends_at: Date;
        choice: string; responded_at: Date; attended: boolean | null; attended_at: Date | null;
        follow_up_choices: { wanted: boolean; respondedAt: string }[];
      }[]>`select r.gathering_id, r.revision, g.venue_name, g.starts_at, g.ends_at, r.choice, r.responded_at,
          attendance.attended, attendance.responded_at as attended_at,
          coalesce((select jsonb_agg(jsonb_build_object('wanted', followup.wanted, 'respondedAt', followup.responded_at)
            order by followup.responded_at, followup.wanted)
            from network.monthly_gathering_followup_choices followup
            where followup.app_id=r.app_id and followup.gathering_id=r.gathering_id and followup.revision=r.revision
              and followup.member_id=r.member_id), '[]'::jsonb) as follow_up_choices
        from network.monthly_gathering_rsvps r
        join network.monthly_gatherings g on g.app_id=r.app_id and g.id=r.gathering_id and g.revision=r.revision
        left join network.monthly_gathering_attendance attendance on attendance.app_id=r.app_id
          and attendance.gathering_id=r.gathering_id and attendance.revision=r.revision and attendance.member_id=r.member_id
        where r.app_id=${a} and r.member_id=${memberId} order by g.starts_at, r.gathering_id` : undefined;
      const entityTags = await tx<{ tag_id: string; facet: string; polarity: string; filter_mode: string; provenance: string; confirmed_by_member: boolean }[]>`
        select tag_id, facet, polarity, filter_mode, provenance, confirmed_by_member from network.entity_tags
        where app_id=${a} and member_id=${memberId} and privacy_scope <> 'agent_private'
        order by tag_id, polarity`.catch(() => []);
      const exchangeItems = a === "ntwrk"
        ? await listMemberExchangeItems(tx, memberId, true).catch(() => [])
        : [];
      return {
        member, facets, intents: [...intents], presence: [...presence], messages: [...messages], opportunities: [...opportunities],
        ...(entityTags.length ? { entityTags: [...entityTags] } : {}),
        ...(exchangeItems.length ? { exchangeItems } : {}),
        ...(gatherings && { gatherings: gatherings.map(gathering => ({
          gatheringId: gathering.gathering_id, revision: gathering.revision, venue: gathering.venue_name,
          startsAt: gathering.starts_at.toISOString(), endsAt: gathering.ends_at.toISOString(),
          rsvp: { choice: gathering.choice, respondedAt: gathering.responded_at.toISOString() },
          attendance: gathering.attended_at === null ? null : { attended: gathering.attended, respondedAt: gathering.attended_at.toISOString() },
          followUpChoices: gathering.follow_up_choices.map(choice => ({ ...choice, respondedAt: new Date(choice.respondedAt).toISOString() })),
        })) }),
      };
    });
    return data && { ...data, photos: await this.photos.list(personId, a) };
  }

  /**
   * The member's availability for the site's Settings (GET /api/me), read from the member record the
   * Network uses (participation_state and participation_window, written by /internal/set-state when the
   * member pauses by text). Nothing is copied: the site reads it on every request. A window that has
   * ended reads as no window. The opt-out (STOP) is not part of it: /api/me shows that in smsOptedIn.
   */
  private async memberParticipation(app: AppInfo, memberId: MemberId): Promise<MemberParticipation | null> {
    const rt = this.runtimeFor(app.id);
    if (!rt) return null;
    const [row] = await rt.scoped(tx => tx`select participation_state, participation_window, prefs from network.members where app_id = ${app.id} and id = ${memberId}`);
    if (!row) return null;
    const now = this.clock.now();
    const p = effectiveParticipation({ participation_state: row.participation_state, participation_window: row.participation_window }, now);
    const w = p.active ? p.window : null;
    const q = row.prefs?.quietHours;
    const quietHours: [number, number] | undefined = Array.isArray(q) && q.length === 2
      && q.every((h: unknown) => typeof h === "number" && Number.isFinite(h) && h >= 0 && h < 24 && Math.round(h * 2) === h * 2)
      ? [q[0], q[1]] : undefined;
    const base = row.participation_state === "paused" ? "paused" : row.participation_state === "quiet" ? "busy" : "open";
    return { state: w ? w.state : base, from: w?.from ?? null, until: w?.until ?? null, ...(quietHours ? { quietHours } : {}) };
  }

  /**
   * Resume from the site's Settings: the availability pause ends now (the window is cleared, and a
   * paused participation state goes back to normal). Messaging consent does not change: a member who
   * texted STOP stays stopped until they text START. The request is an event, like the agent's.
   */
  private async resumeMember(app: AppInfo, memberId: MemberId): Promise<void> {
    const rt = this.runtimeFor(app.id);
    if (!rt) return;
    await rt.scoped(async tx => {
      const [row] = await tx`select participation_state, participation_window from network.members where app_id = ${app.id} and id = ${memberId} for update`;
      if (!row || (row.participation_window === null && row.participation_state !== "paused")) return;
      await tx`update network.members set participation_window = null,
        participation_state = case when participation_state = 'paused' then 'normal' else participation_state end where app_id = ${app.id} and id = ${memberId}`;
      await tx`insert into network.events(app_id, at, actor_type, actor_id, type, object_type, object_id, payload)
        values (${app.id}, ${new Date(this.clock.now())}, 'member', ${memberId}, 'member_state_requested', 'member', ${memberId}, ${{ state: "open", from: null, until: null, source: "site" }}::jsonb)`;
    });
  }

  private async memberHome(ctx: MemberHookContext): Promise<HomeInput | null> {
    const [row] = await this.runtimeFor(ctx.app.id)?.scoped(tx => tx`select home_city, home_area from network.members where app_id=${ctx.app.id} and id=${ctx.memberId} and person_id=${ctx.personId}::uuid`) ?? [];
    const homeCity = homeCityOf(row?.home_city);
    return homeCity ? { homeCity, ...(row.home_area ? { neighborhood: row.home_area } : {}) } : null;
  }

  private async correctHome(ctx: MemberHookContext, input: HomeInput): Promise<HomeInput | "runtime_change_unsupported" | null> {
    // Hold this app's runtime locks while checking ownership and updating the home, so an inbound
    // unit cannot observe a partial correction. Cross-runtime moves are refused below.
    const runtimes = [...this.runtimes.values()].filter(r => r.app.id === ctx.app.id).sort((a, b) => a.id.localeCompare(b.id));
    const locked = (i: number): Promise<HomeInput | "runtime_change_unsupported" | null> => i < runtimes.length
      ? runtimes[i]!.store.withLock(() => locked(i + 1))
      : this.sql.begin(async tx => {
        await tx`select set_config('app.app_id', ${ctx.app.id}, true)`;
        const [member] = await tx`select m.home_city, m.home_area, pm.profile from network.members m
          join platform.memberships pm on pm.app_id=m.app_id and pm.member_id=m.id and pm.person_id=m.person_id
          join platform.people p on p.id=m.person_id
          join platform.phone_identities ph on ph.person_id=p.id and ph.e164=${ctx.e164}
          where m.app_id=${ctx.app.id} and m.id=${ctx.memberId} and m.person_id=${ctx.personId}::uuid
            and pm.state in ('active','onboarding') and pm.review is null and p.deleted_at is null and ph.hold is null
            and m.account_status not in ('invited','removed','restricted')
            and not exists(select 1 from platform.bans b where b.person_id=p.id or b.phone_hash=${this.phoneKey(ctx.e164)})
          for update of m, pm, p, ph`;
        if (!member) return null;
        // Moving between existing runtime stores needs a full conversation-state transfer. Never
        // silently abandon that state; an unserved home still uses the same default runtime.
        if (this.runtimeForHome(ctx.app.id, member.home_city) !== this.runtimeForHome(ctx.app.id, input.homeCity)) return "runtime_change_unsupported";
        const homes = await tx`select city, areas from network.presence where app_id=${ctx.app.id} and member_id=${ctx.memberId} and type='home'`;
        const area = input.neighborhood ?? null, areas = area ? [area] : [];
        const profile = { ...member.profile, homeCity: input.homeCity };
        if (area) profile.neighborhood = area; else delete profile.neighborhood;
        if (member.home_city === input.homeCity && member.home_area === area && JSON.stringify(member.profile) === JSON.stringify(profile)
          && homes.length === 1 && homes[0]!.city === input.homeCity && JSON.stringify(homes[0]!.areas) === JSON.stringify(areas)) return input;
        await tx`update platform.memberships set profile=${profile}::jsonb where app_id=${ctx.app.id} and person_id=${ctx.personId}::uuid`;
        await tx`update network.members set home_city=${input.homeCity}, home_area=${area} where app_id=${ctx.app.id} and id=${ctx.memberId}`;
        await tx`delete from network.presence where app_id=${ctx.app.id} and member_id=${ctx.memberId} and type='home'`;
        await tx`insert into network.presence(app_id,member_id,city,type,areas) values (${ctx.app.id},${ctx.memberId},${input.homeCity},'home',${tx.array(areas,"TEXT")})`;
        return input;
      });
    return locked(0);
  }

  /**
   * The public API the four sites call (/api/*). Built on first use: outside dev it needs an OTP
   * provider (OTP_PROVIDER=twilio) and Turnstile (TURNSTILE_SECRET_KEY); the dev shortcuts refuse.
   */
  get publicApi(): PublicApi {
    this.api ??= createPublicApi({
      store: this.people, turnstile: this.apiOptions?.turnstile ?? turnstileFromEnv(this.env),
      hashKey: this.hashKey, apps: this.apps, env: this.env,
      now: () => this.clock.now(), log: this.log, ...this.apiOptions, ...this.hooks(), photos: this.photos, photoLinks: this.photoLinks, photoPages: this.photoPages,
      participation: ctx => this.memberParticipation(ctx.app, ctx.memberId),
      onResume: ctx => this.resumeMember(ctx.app, ctx.memberId),
      onManageDomains: ctx => this.manageMemberDomains(ctx),
      home: ctx => this.memberHome(ctx),
      onHome: (ctx, input) => this.correctHome(ctx, input),
      onEmployerVerifyStart: async (ctx, input) => {
        const rt = await this.runtimeOfMember(ctx.app.id, ctx.memberId) ?? this.runtimeFor(ctx.app.id);
        if (!rt) return { ok: false, error: "not_ready" };
        return this.startEmployerEmailVerification(rt, ctx.memberId as MemberId, input);
      },
      onEmployerVerifyConfirm: async (ctx, input) => {
        const rt = await this.runtimeOfMember(ctx.app.id, ctx.memberId) ?? this.runtimeFor(ctx.app.id);
        if (!rt) return { ok: false, error: "not_ready" };
        return this.confirmEmployerEmailVerification(rt, ctx.memberId as MemberId, input, ctx.personId);
      },
      onListSources: async ({ personId }) => {
        const [sources, pendingBatches] = await Promise.all([
          this.connectedSources.listSources(personId),
          this.connectedSources.listPendingBatches(personId),
        ]);
        return {
          sources: sources.map(s => ({
            id: s.id,
            provider: s.provider,
            scopes: s.scopes,
            syncMode: s.syncMode,
            status: s.status,
            lastSyncedAt: s.lastSyncedAt !== null ? new Date(s.lastSyncedAt).toISOString() : null,
          })),
          pendingBatches: pendingBatches.map(b => ({
            batchId: b.batchId,
            app: b.app,
            revision: b.revision,
            expiresAt: new Date(b.expiresAt).toISOString(),
            pendingCount: b.pendingCount,
          })),
        };
      },
      onStartGoogleSource: async ({ personId, e164, app, siteOrigin }, input) => {
        if (input.capabilities && !input.capabilities.every(isValidGoogleCapability)) {
          return { ok: false, error: "invalid" };
        }
        if (input.syncMode !== undefined && !isValidSyncMode(input.syncMode)) {
          return { ok: false, error: "invalid" };
        }
        const started = await this.connectedSources.startGoogleConnect({
          personId,
          e164,
          app,
          siteOrigin,
          capabilities: input.capabilities as GoogleConnectCapability[] | undefined,
          syncMode: input.syncMode,
          returnPath: input.returnPath,
        });
        if (!started.ok) return started;
        return {
          ok: true,
          url: started.url,
          source: {
            id: started.source.id,
            provider: started.source.provider,
            scopes: started.source.scopes,
            syncMode: started.source.syncMode,
            status: started.source.status,
            lastSyncedAt: started.source.lastSyncedAt !== null ? new Date(started.source.lastSyncedAt).toISOString() : null,
          },
        };
      },
      onCompleteGoogleSource: async ({ personId, e164, app }, input) => {
        const completed = await this.connectedSources.completeGoogleConnect({
          personId,
          e164,
          app,
          connectionId: input.connectionId,
          timezone: input.timezone,
        });
        if (!completed.ok) return completed;
        return {
          ok: true,
          status: completed.status,
          batchId: completed.batchId,
          suggestionCount: completed.suggestionCount,
          ...(completed.scanError ? { scanError: completed.scanError } : {}),
          source: {
            id: completed.source.id,
            provider: completed.source.provider,
            scopes: completed.source.scopes,
            syncMode: completed.source.syncMode,
            status: completed.source.status,
            lastSyncedAt: completed.source.lastSyncedAt !== null ? new Date(completed.source.lastSyncedAt).toISOString() : null,
          },
        };
      },
      onSyncGoogleSource: async ({ personId, e164, app }, input) => {
        const synced = await this.connectedSources.syncGoogleConnect({
          personId,
          e164,
          app,
          connectionId: input.connectionId,
          timezone: input.timezone,
        });
        if (!synced.ok) return synced;
        return {
          ok: true,
          status: synced.status,
          batchId: synced.batchId,
          suggestionCount: synced.suggestionCount,
          ...(synced.scanError ? { scanError: synced.scanError } : {}),
          source: {
            id: synced.source.id,
            provider: synced.source.provider,
            scopes: synced.source.scopes,
            syncMode: synced.source.syncMode,
            status: synced.source.status,
            lastSyncedAt: synced.source.lastSyncedAt !== null ? new Date(synced.source.lastSyncedAt).toISOString() : null,
          },
        };
      },
      onUpdateSourceSyncMode: async ({ personId, sourceId }, syncMode) => {
        if (!isValidSyncMode(syncMode)) return null;
        const updated = await this.connectedSources.updateSyncMode(personId, sourceId, syncMode);
        if (!updated) return null;
        return {
          id: updated.id,
          provider: updated.provider,
          scopes: updated.scopes,
          syncMode: updated.syncMode,
          status: updated.status,
          lastSyncedAt: updated.lastSyncedAt !== null ? new Date(updated.lastSyncedAt).toISOString() : null,
        };
      },
      onDisconnectSource: async ({ personId, e164, sourceId }) => this.connectedSources.disconnectSource(personId, sourceId, true, e164),
      onStartIdentityVerification: async (req, ctx) =>
        (await handleStripeIdentityHttpRequest(req, {
          store: this.stripeIdentityStore,
          authenticateSession: async () => ({
            personId: ctx.personId,
            appId: ctx.appId,
            ...(ctx.memberId ? { memberId: ctx.memberId as MemberId } : {}),
          }),
          env: this.env,
          now: () => this.clock.now(),
          fetchFn: this.stripeIdentityFetch,
        })) ?? Response.json({ ok: false, error: "not_found" }, { status: 404 }),
      onGetSuggestionBatch: async ({ personId, app, batchId }) => {
        const batch = await this.connectedSources.getSuggestionBatch(personId, app, batchId);
        if (!batch) return null;
        return {
          id: batch.id,
          revision: batch.revision,
          expiresAt: new Date(batch.expiresAt).toISOString(),
          suggestions: batch.suggestions.map(s => ({
            id: s.id,
            source: s.source,
            observedAt: new Date(s.observedAt).toISOString(),
            kind: s.kind,
            value: s.value,
            tags: s.tags,
            confidence: s.confidence,
            scope: s.scope,
          })),
        };
      },
      onDecideSuggestionBatch: async ({ personId, app, batchId }, input) =>
        this.connectedSources.decideSuggestionBatch(personId, app, { batchId, revision: input.revision, decisions: input.decisions }),
      homeHelpVenue: (app, who, input) => this.privateHomeHelpVenue(app, who, input),
      calendarInvite: async (app, code) => (await this.runtimeFor(app.id)?.scoped(tx => requestedCalendarFile(tx, this.accountsFor(tx), app, code, () => this.clock.now())))
        ?? Response.json({ ok: false, error: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } }),
      // Each code Twilio Verify sends is a cost row (cost.ts).
      otp: this.cost.meterOtp(this.apiOptions?.otp ?? otpProviderFromEnv(this.env)),
    });
    return this.api;
  }
  /** The public API handler for serveHttp: /cal/:token.ics, /api/* or 404. */
  publicFetch = async (req: Request, server?: PeerInfo): Promise<Response> => {
    const pathname = new URL(req.url).pathname;
    const calMatch = /^\/cal\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\.ics$/.exec(pathname);
    if (calMatch) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return Response.json({ ok: false, error: "method_not_allowed" }, { status: 405, headers: { "cache-control": "private, no-store" } });
      }
      return this.renderCalendarIcs(calMatch[1]!, this.clock.now());
    }
    return (await this.publicApi.fetch(req, server)) ?? Response.json({ ok: false, error: "not_found" }, { status: 404 });
  };

  // ------------------------------------------------------------------ inbound
  private async route(ev: Extract<ChannelEvent, { kind: "message" }>, forced?: AppId, threadRead = false, reportReply = false): Promise<Route> {
    let dedicated = forced;
    if (!dedicated && ev.to) {
      const line = normalizeAddress(ev.to);
      const [r] = await this.sql`select app_id from platform.app_lines where line_e164 = ${line}`;
      if (r && isAppId(r.app_id)) dedicated = r.app_id;
    }
    const profileApp = dedicated ? undefined : profileReadRequest(ev.text, this.apps)?.app;
    const survey = dedicated ? undefined : interruptionFeedbackAnswer(ev.text);
    const surveyApp = survey && isAppId(survey.app) ? survey.app : undefined;
    const intent = !ev.mediaUrls?.length ? memberQuestion(ev.text) : undefined;
    const bareChoice = intent?.kind === "choice" && "bare" in intent && intent.bare === true;
    const namesNetwork = !!this.inboundTurn() && (intent?.namedNetwork || (intent?.kind === "choice" && !bareChoice));
    const keywordApp = dedicated || profileApp || surveyApp ? undefined : namesNetwork ? "ntwrk" : this.namedApp(ev.text);
    const e164 = normalizePhone(ev.from);
    const bare = lower(ev.text.trim()).replace(/[.!?]+$/, "");
    const pendingEnrollmentAnswer = !!keywordApp && (bare === keywordApp || bare === publicAppId(keywordApp)) && !!this.runtimeFor(keywordApp)
      && enrollmentApps(ev.text).includes(keywordApp) && !!e164 && !!await this.pendingOf(e164, "looking_for", "ntwrk")
      && !!await this.accounts.activeMembership(this.apps.ntwrk, { e164, personId: null });
    const explicitFacts = { dedicated: !!dedicated, profileApp: !!profileApp, surveyApp: !!surveyApp, pendingEnrollmentAnswer, appKeyword: !!keywordApp };
    const explicit = checkExplicitRoute(initialRoute, explicitFacts);
    if (explicit.phase === "DedicatedRoute" && dedicated) return { app: dedicated, shared: false };
    if (explicit.phase === "ProfileRoute" && profileApp) return { app: profileApp, shared: true };
    if (explicit.phase === "SurveyRoute" && surveyApp) return { app: surveyApp, shared: true };
    if (explicit.phase === "LookingForRoute") return { app: "ntwrk", shared: true };
    if (explicit.phase === "KeywordRoute" && keywordApp) return { app: keywordApp, shared: true };
    const mine = (await this.memberApps(ev.from)).filter(x => this.runtimeFor(x.app));
    if (threadRead && e164) {
      const ranked = [...mine].sort((a, b) => (b.lastItem ?? 0) - (a.lastItem ?? 0) || (b.lastOut ?? 0) - (a.lastOut ?? 0));
      for (const { app, memberId } of ranked) {
        const rt = this.runtimeFor(app)!;
        const binding = await rt.scoped(tx => memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164 }));
        if (binding?.member) return { app, shared: true };
      }
      return { app: "ntwrk", shared: true };
    }
    const safety = reportReply && e164 ? await this.sharedReportReply(e164, ev, mine) : undefined;
    if (safety && safety !== "ambiguous") return { app: safety.app, shared: true, reportReply: safety };
    const shared = (app: AppId): Route => ({ app, shared: true, ...(safety === "ambiguous" ? { reportReply: safety } : {}) });
    const pending = e164 ? await this.pendingOf(e164, "join") : undefined;
    const alreadyInPendingApp = !!pending && mine.some(x => pendingMatchesApp(pending.app, x.app));
    const hasMembership = mine.length > 0;
    const pendingDayKey = BirthDay.earliestDayKeyOf(this.clock.now());
    const pendingAnswer = shouldReadPendingAnswer(!!pending, alreadyInPendingApp, hasMembership)
      ? pendingJoinAnswer(ev.text, this.appWords(), pendingDayKey, pending) : undefined;
    const answerHasAge = pendingAnswer?.age !== undefined || pendingAnswer?.unclearDate !== undefined || pendingAnswer?.ageConflict === true;
    const answerCompletesPendingJoin = pendingAnswer !== undefined
      && pending !== undefined && pending.age !== null && !pending.name
      && joinNameAnswer(ev.text, this.appWords(), pendingDayKey);
    const offered = e164 && pending && !alreadyInPendingApp
      ? this.pendingLaneConsents.get(`${this.phoneKey(e164)}:${pending.app}`) ?? await this.savedLaneOffer(e164, pending) : undefined;
    const pendingLane = offered && this.clock.now() - offered.at < PENDING_MS ? offered : undefined;
    const safetyApp = await this.safetyRoute(mine, ev.text, answerHasAge, pendingLane?.at ?? -1);
    if (!safetyApp && pending && pendingLane
      && /^(?:yes|yeah|yep|yup|sure|ok|okay|confirm|turn it on|enable it|go ahead|no|nope|nah|cancel|skip|never ?mind)\b/i.test(ev.text.trim())
      && !mine.some(x => x.lastItem !== null && x.lastItem > pendingLane.at)) return shared(pending.app);
    const fallback = checkFallbackRoute(explicit, {
      safetyClaim: !!safetyApp, hasPendingJoin: !!pending, alreadyInPendingApp, hasMembership, answerHasAge,
      answerCompletesPendingJoin, hasOpenItem: mine.some(x => x.lastItem !== null),
    });
    if (fallback.phase === "SafetyRoute" && safetyApp) return shared(safetyApp);
    if (fallback.phase === "PendingJoinRoute" && pending) return shared(pending.app);
    if (fallback.phase === "OpenItemRoute") {
      const open = mine.filter(x => x.lastItem !== null).sort((a, b) => b.lastItem! - a.lastItem!)[0]!;
      return shared(open.app);
    }
    if (fallback.phase === "RecentAppRoute") {
      const last = [...mine].sort((a, b) => (b.lastOut ?? 0) - (a.lastOut ?? 0))[0]!;
      return e164 && mine.some(x => x.app === "ntwrk") ? this.networkMemberRoute(e164, ev, last, shared) : shared(last.app);
    }
    if (mine.length === 0 && e164 && !pending) {
      const enableCmd = smsDomainCommand(ev.text);
      if (enableCmd?.action === "enable" && enableCmd.domains.length === 1) {
        const targetApp = DOMAIN_TO_APP[enableCmd.domains[0]!];
        if (this.runtimeFor(targetApp)) {
          return shared(targetApp);
        }
      }
    }
    return shared("ntwrk");
  }

  // spec/lineRouting.md, "A request goes to the joined group that offers it"
  private async networkMemberRoute(e164: string, ev: Extract<ChannelEvent, { kind: "message" }>, last: { app: AppId; memberId: MemberId }, shared: (app: AppId) => Route): Promise<Route> {
    const requested = ev.mediaUrls?.length ? undefined : await this.requestedGroup(e164, ev.text, last);
    if (requested) return { ...shared(requested), requested: true };
    const group = last.app === "ntwrk" ? undefined : await this.runtimeOfMember(last.app, last.memberId);
    const handedOver = await group?.readState(n => n.handedOver(last.memberId));
    if (conversationReturnsToNetwork(true, !!handedOver, !!handedOver?.questionOpen)) return shared("ntwrk");
    return handedOver ? { ...shared(last.app), requested: true } : shared(last.app);
  }

  private async requestedGroup(e164: string, text: string, current: { app: AppId; memberId: MemberId }): Promise<AppId | undefined> {
    const asked = classify(text.trim());
    if (asked.kind !== "people_request" || asked.abuse.length) return undefined;
    const app = GROUP_APPS.find(id => ALLOWED_CATEGORIES[id]?.includes(asked.category ?? "social"));
    if (!app || app === current.app || !this.runtimeFor(app)) return undefined;
    const rt = await this.runtimeOfMember(current.app, current.memberId);
    const answers = !!rt && !await rt.readState(n => n.takesRequest(current.memberId, asked.directPeopleAsk === true));
    return requestGoesToGroup(true, !!await joinedGroup(this.sharedGroupDeps(), e164, app), true, answers) ? app : undefined;
  }

  private async sharedReportReply(e164: string, ev: Extract<ChannelEvent, { kind: "message" }>,
    memberships: readonly { app: AppId; memberId: MemberId }[]): Promise<SharedReportReply | undefined> {
    const names = memberships.length > 1 ? pendingReportReplyNames(ev.text) : [];
    if (!names.length || this.inboundTurn()?.from !== e164) return;
    const person = await this.accounts.personFor(e164);
    if (!person) return;
    const matches = (await Promise.all(memberships.map(async ({ app, memberId }) => {
      const membership = await this.people.getMembership(person.id, app);
      if (membership?.memberId !== memberId || membership.state !== "active" || membership.review !== null) return [];
      const rt = await this.runtimeOfMember(app, memberId);
      const choices = await rt?.readState(net => net.pendingReportChoices(memberId, names, ev.receivedAt)) ?? [];
      return choices.map(choice => ({ app, personId: person.id, memberId, choice }));
    }))).flat();
    switch (sharedReportRoute(true, matches.length)) {
      case "UniqueReportRoute": return matches[0]?.choice.routable ? matches[0] : undefined;
      case "AmbiguousReportRoute": return "ambiguous";
      case "NoReportRoute": return;
    }
  }

  private async safetyRoute(mine: { app: AppId; memberId: MemberId; lastOut: number | null }[], text: string, joinAnswerWithAge: boolean, newestOfferAt: number): Promise<AppId | undefined> {
    const kind = classify(text.trim()).kind;
    const safetyCommand = kind === "block" || kind === "report";
    if (!safetyRouteReadNeeded(mine.length + (newestOfferAt >= 0 ? 1 : 0), safetyCommand, text.trim().split(/\s+/).length)) return undefined;
    let lead: { app: AppId; at: number } | undefined;
    for (const { app, memberId } of mine) {
      const rt = await this.runtimeOfMember(app, memberId);
      if (!rt) continue;
      const questionStored = !safetyCommand && await this.safetyQuestionStored(rt, memberId);
      if (!safetyAppReadNeeded(safetyCommand, questionStored)) continue;
      const facts = await rt.readState(n => n.safetyRouteFacts(memberId, text));
      const newestOtherMessageAt = Math.max(newestOfferAt, ...mine.filter(x => x.app !== app).map(x => x.lastOut ?? -1));
      const claims = safetyCommand ? safetyCommandClaims(facts.meetingAt) : safetyAnswerClaims(facts.pendingSafetyAt, newestOtherMessageAt, joinAnswerWithAge);
      const at = safetyCommand ? facts.meetingAt : facts.pendingSafetyAt;
      if (safetyClaimLeads(claims, at, lead?.at ?? -1)) lead = { app, at };
    }
    return lead?.app;
  }

  private async safetyQuestionStored(rt: NetworkRuntime, memberId: MemberId): Promise<boolean> {
    const waiting = [{ id: memberId, pendingSafety: {} }];
    const [row] = await rt.scoped(tx => tx`select (state->'members') @> ${tx.json(waiting)}::jsonb as waiting from network.network_state where id = ${rt.pg.id}`);
    return row?.waiting === true;
  }

  /** The apps this address is a joined member of, across apps (platform.member_apps: ids and times only). */
  async memberApps(address: string): Promise<{ app: AppId; memberId: MemberId; lastOut: number | null; lastItem: number | null }[]> {
    // spec/textEnrollment.md, "A pending join routes only a possible join answer"
    const rows = await this.sql`select app_id, member_id, last_out, last_item
      from platform.member_apps(${normalizeAddress(address)}, ${this.sql.array(openRouteOpportunityStates, "TEXT")})`;
    return (rows as any[]).filter(r => isAppId(r.app_id)).map(r => ({
      app: r.app_id as AppId, memberId: r.member_id, lastOut: r.last_out ? new Date(r.last_out).getTime() : null, lastItem: r.last_item ? new Date(r.last_item).getTime() : null,
    }));
  }

  private appWords() { return Object.values(this.apps).flatMap(a => [a.id, ...a.domain.split(".")]); }

  /** A standalone app keyword, a 1-tap `join <door> <draft>` handoff, a prepared Career signup, or an explicitly app-named Career command. */
  namedApp(text: string): AppId | undefined {
    if (namesCareerSearch(text) || namesCareerGigSearch(text)) return "career";
    const lineBreak = text.indexOf("\n");
    if (lineBreak >= 0) {
      const header = text.slice(0, lineBreak).replace(/\r$/, "");
      const normalized = header === `join ${publicAppId("career")}` ? "join career" : header;
      if (preparedCareerTextNamesApp(normalized, !!text.slice(lineBreak + 1).trim())) return "career";
    }
    return keywordApp(text, this.apps) ?? parseJoinWithDraft(text, this.apps)?.app ?? prefixedAppDomain(text, this.apps)?.app;
  }

  /**
   * True when an inbound message explicitly asks to join/rejoin/turn on `appId` in plain
   * language (e.g. "join friends", "rejoin friends", "turn on friends", "enable friends",
   * or "join friends <draft>"). Never matches bare greetings, unrelated "yes", or random text.
   */
  private isExplicitAppRejoin(text: string, appId: AppId): boolean {
    const trimmed = text.normalize("NFKC").trim();
    if (!trimmed) return false;
    if (/^(?:re-?)?join\s+/i.test(trimmed)) {
      if (keywordApp(trimmed, this.apps) === appId || parseJoinWithDraft(trimmed, this.apps)?.app === appId) {
        return true;
      }
    }
    const domain = APP_TO_DOMAIN[appId];
    if (domain) {
      const cmd = smsDomainCommand(trimmed);
      if (cmd?.action === "enable" && cmd.domains.includes(domain)) return true;
    }
    return false;
  }

  /** A pending text flow of this phone that is not older than a day. */
  private async pendingOf(e164: string, kind: PendingText["kind"], app?: AppId): Promise<PendingText | undefined> {
    const p = await this.people.getPending(this.phoneKey(e164), kind, app);
    return p && this.clock.now() - p.at < PENDING_MS ? p : undefined;
  }

  /** A verified, parsed channel event (Blooio webhook). `app`: the per-app webhook path. */
  inboundTurn = () => this.inbox.currentTurn();
  collectReplies = (tx: SQL, replies: CollectedReply[], reason?: AtomicReplyReason) => this.inbox.collect(tx, replies, reason);

  async inbound(ev: ChannelEvent, o: { app?: AppId } = {}): Promise<InboundOutcome> {
    switch (ev.kind) {
      case "ignored": case "typing": return "ignored";
      case "status": {
        // A receipt for any app's message on the line (the queue is shared): the row's own network stores it.
        const d = await this.lineAdapter()?.status?.(ev);
        const rt = d?.memberId && d.app && isAppId(d.app) ? this.runtimeFor(d.app) : undefined;
        if (d && rt) await rt.storeStatuses([d]);
        return "status";
      }
      case "safety":
        await this.lineAdapter()?.lineSafety?.(ev.type === "safety.number_banned" ? "review" : ev.action, ev.type);
        this.log(`[safety] ${ev.type} action=${ev.action ?? "-"}`);
        return "safety";
      case "reaction": {
        // spec/safetyCase.md, "A ban allows only carrier commands and app leave"
        const reactor = normalizePhone(ev.from);
        if (!reactor || !(await this.accounts.banned(reactor))) await this.lineAdapter()?.engaged?.(ev.from);
        return "reaction";
      }
      case "message": break;
    }
    if (ev.isGroup) return "ignored_group";
    const kw = platformKeyword(ev.text);
    const factCommand = !kw && memberFactCommand(ev.text);
    const intentCommand = !kw ? standingIntentCommand(ev.text) : undefined;
    const controls = !kw && participationCommand(ev.text);
    const vouchCmd = !kw && !ev.mediaUrls?.length ? vouchMemberCommand(ev.text) : undefined;
    const calendar = !kw && calendarInviteRequest(ev.text);
    const gatheringRsvp = !kw && gatheringRsvpCommand(ev.text);
    const gatheringFollowup = !kw && gatheringFollowupRequested(ev.text);
    const surveyAnswer = !kw && interruptionFeedbackAnswer(ev.text);
    const travel = !kw && this.inboundTurn() ? travelPresenceCommand(ev.text, this.clock.now()) : undefined;
    const travelCancel = !kw && this.inboundTurn() ? travelCancellationCommand(ev.text) : undefined;
    const soloEvents = !kw && this.inboundTurn() ? soloConciergeRequest(ev.text) : undefined;
    const threadRead = !kw && threadUpdateRequested(ev.text);
    const e164 = normalizePhone(ev.from);
    const banned = !!e164 && await this.accounts.banned(e164);
    const leavingId = leaveTarget(ev.text, this.apps);
    const stopRequested = kw === "stop" || kw === "stop_all";
    const legacyEngagement = !banned && !this.inboundTurn() && !intentCommand && !factCommand && !controls && !vouchCmd && !calendar
      && !gatheringRsvp && !gatheringFollowup && inboundReleasesHeldTexts(stopRequested, leavingId !== undefined);
    const signed = !!this.inboundTurn() && !banned;
    const reportReply = signed && !kw && !factCommand && !intentCommand && !controls && !vouchCmd && !calendar
      && !gatheringRsvp && !gatheringFollowup && !surveyAnswer && !travel && !travelCancel && !soloEvents;
    const route = await this.route(ev, o.app, threadRead && signed, reportReply);
    const app = this.apps[route.app];
    const joinedMember = (await this.memberApps(ev.from)).find(m => m.app === route.app);
    let rt = joinedMember && await this.runtimeOfMember(route.app, joinedMember.memberId);
    if (!rt) {
      for (const candidate of this.runtimes.values()) {
        if (candidate.app.id !== route.app) continue;
        await candidate.identities();
        if (candidate.memberOf(ev.from)) { rt = candidate; break; }
      }
    }
    rt ||= this.runtimeFor(route.app);
    if (!rt) { this.log(`[inbound] no network runs for ${route.app}; not stored`); return "no_network"; }
    // Only the routed network's address book (each runtime refreshes its own inside its units of work).
    await rt.identities();
    const memberId = rt.memberOf(ev.from);
    const turn = this.inboundTurn();
    if (turn) { turn.app = app.id; turn.memberId = memberId; }
    const t = this.clock.now();
    const rowId = `in:${ev.channel}:${ev.messageId}`;
    const profileRead = !kw ? profileReadRequest(ev.text, this.apps) : undefined;
    const line = ev.to ? normalizeAddress(ev.to) : undefined;
    const declineAtAge = async () => {
      await this.sendAgeRefusal(rt, ev.from, rowId);
      return "under_age" as const;
    };

    let gate = readLineCommand(lineGateStart, LINE_COMMAND[kw ?? "none"], !!leavingId);
    if (gate.phase === "LineStopped") return this.stop(kw === "stop_all" ? "stop_all" : "stop", ev.from, app, rt, rowId, line, ev);

    gate = checkLineBan(gate, banned);
    if (gate.phase === "LineBannedIgnored") { this.log(`[inbound] a banned number (${rt.id}): not handled`); return "held"; }
    if (gate.phase === "LineBannedHelp") {
      await this.direct(rt, ev.from, app.brand.help, `sys:${rowId}`, "compliance");
      return "held";
    }

    const memberAge = e164 && memberId ? await this.accounts.lowestAge(e164, await this.accounts.personFor(e164)) : undefined;
    gate = checkLineAge(gate, memberAge ?? -1);
    if (gate.phase === "LineAgeDeclined") return declineAtAge();
    if (gate.phase === "LineUnderageHelp") {
      await this.direct(rt, ev.from, app.brand.help, `sys:${rowId}`, "compliance");
      return "handled";
    }
    // Legacy webhooks own transport engagement. A signed turn admits its canonical member after policy processing.
    if (legacyEngagement && kw !== "start") await this.lineAdapter()?.engaged?.(ev.from);

    gate = checkLineInviteDecline(gate, memberInviteDeliveryCommand(ev.text)?.kind === "decline");
    if (gate.phase === "LineInviteDeclined") {
      if (turn && e164) await rt.scoped(async tx => {
        await this.expectedInvitations.decline(tx, e164);
        await this.seedInvitations.decline(tx, {app: app.id, e164});
      });
      return "handled";
    }
    gate = checkLineNumberHold(gate, lineNumberHoldReadNeeded(banned) && !!e164 && (await this.accounts.seen(e164)) === "held");
    if (gate.phase === "LineNumberHeld") {
      this.log(`[inbound] a number on hold for review (${rt.id}): not handled`);
      if (lineHeldNumberGetsHelp(gate.phase, gate.command)) await this.direct(rt, ev.from, app.brand.help, `sys:${rowId}`, "compliance");
      return "held";
    }

    if (factCommand) {
      if (!memberId || !turn || ev.mediaUrls?.length) return "profile_fact_edit";
      return this.memberUnit(rt, memberId, ev, rowId, undefined);
    }
    if (gatheringRsvp || gatheringFollowup) {
      if (banned || !memberId || !turn || ev.mediaUrls?.length) return gatheringRsvp ? "gathering_rsvp" : "gathering_followup";
      return this.memberUnit(rt, memberId, ev, rowId, undefined);
    }
    if (!kw && isCareerDomain(route.app) && (careerSearchCommand(ev.text) || careerGigSearchCommand(ev.text))) {
      if (!memberId || !turn || ev.mediaUrls?.length) return "career_candidate_search";
      return this.memberUnit(rt, memberId, ev, rowId, undefined);
    }

    // Photos by text (photoIntake.ts): the answer to the photo consent ask, then any attachment. A photo
    // from a minor, an unknown age, a banned person or a non-member of love is dropped before it is fetched.
    // Only an explicit YES PHOTOS / NO PHOTOS routed to love: a bare yes or no goes on to the Network (a probe, a date ask, another app).
    const ownText = !banned && e164 && !kw && !profileRead && !intentCommand ? e164 : undefined;
    if (ownText && (await this.photoIntake.consentAnswer(ownText, ev.text, rowId, route.app))) return "handled";
    if (ownText && !ev.mediaUrls?.length && (await this.photoIntake.addRequest(ownText, ev.text, rowId, route.app))) return "photo_add";
    if (ownText && !ev.mediaUrls?.length && (await this.photoIntake.deleteRequest(ownText, ev.text, rowId))) return "photo_delete";
    if (!banned && e164 && memberId && !kw && !ev.mediaUrls?.length && phoneChangeLinkRequest(ev.text)) {
      await this.direct(rt, ev.from, phoneChangeLinkReply(this.siteOrigin(app)), `sys:${rowId}`, "reply");
      return "phone_change_link";
    }
    if (!banned && e164 && ev.mediaUrls?.length && !profileRead && !intentCommand &&
        textPhotoLineAllowed(route.shared, route.app === PHOTO_APP)) {
      // A provider retry of the same message takes no photo twice.
      const first = (await this.people.hit(`photo_msg:${rowId}`, DAY, t)).count === 1;
      const r = first ? await this.photoIntake.photosIn(e164, ev.mediaUrls, rowId) : { outcome: "duplicate" as const };
      if (r.outcome !== "not_member" && !ev.text.trim()) return "handled";
    }
    if (ownText && memberId && turn && !leavingId && isLoveDomain(route.app)
      && await this.photoRelayFlow.turn({ rt, e164: ownText, memberId, personId: (await this.accounts.personFor(ownText))?.id, text: ev.text, rowId })) return "handled";

    // "leave <app>": that app only, on any line.
    const leaving = leavingId ? this.apps[leavingId] : undefined;
    if (leaving && e164) {
      const leaveMember = (await this.memberApps(ev.from)).find(m => m.app === leaving.id);
      const lrt = (leaveMember && await this.runtimeOfMember(leaving.id, leaveMember.memberId)) || this.runtimeFor(leaving.id);
      const notInApp = async () => {
        await this.direct(rt, ev.from, this.copyOf(leaving).notInApp, `sys:${rowId}`, "compliance");
        return "handled" as const;
      };
      if (!lrt) return notInApp();
      if (lrt !== rt) await lrt.identities();
      const person = await this.accounts.personFor(e164);
      const routedId = lrt.memberOf(ev.from);
      // A retry can follow Network cleanup that finished before the membership tombstone was written.
      const membership = !routedId && person ? await this.people.getMembership(person.id, leaving.id) : undefined;
      const lid = routedId ?? membership?.memberId;
      if (!lid || leaveReply(!!routedId, membership?.state === "invited", membership?.state === "removed", !!membership) === "NotInAppReply") {
        const at = this.consentAt(ev);
        if (!await this.accounts.leave(leaving, { e164, personId: person?.id ?? null }, { at, line, ref: rowId, expectedMemberId: undefined })) return "held";
        await this.people.deletePending(this.phoneKey(e164), "join", leaving.id);
        this.clearPendingPhoneMaps(this.phoneKey(e164), leaving.id);
        if (turn) { turn.consent = {state: "opted_out", scope: "app", app: leaving.id, at}; turn.confirmation = {id: `sys:${rowId}`, body: this.copyOf(leaving).notInApp}; }
        return notInApp();
      }
      if (!person && !await lrt.scoped(async tx => (await tx`select id from network.members
        where app_id=${leaving.id} and id=${lid} and person_id is null`).length > 0)) return "held";
      const at = this.consentAt(ev);
      const left = await this.accounts.leave(leaving, { e164, personId: person?.id ?? null },
        { at, line, ref: rowId, expectedMemberId: person && lid ? lid : undefined });
      if (!left) return "held";
      if (!person && lid && !(await this.accounts.optedIn(leaving.id, e164))) await this.forget(leaving, lid);
      await this.people.deletePending(this.phoneKey(e164), "join", leaving.id);
      this.clearPendingPhoneMaps(this.phoneKey(e164), leaving.id);
      if (turn) { turn.app = leaving.id; turn.memberId = lid; turn.consent = {state: "opted_out", scope: "app", app: leaving.id, at}; turn.confirmation = {id: `sys:${rowId}`, body: this.copyOf(leaving).leftApp}; }
      await this.direct(lrt, ev.from, this.copyOf(leaving).leftApp, `sys:${rowId}`, "compliance");
      return "left";
    }
    if (banned) return "held";

    if (threadRead) {
      if (!turn || !e164 || !memberId || ev.mediaUrls?.length) return "inbox_updates";
      return this.threadUpdatesTurn(rt, memberId, ev, rowId, route);
    }

    if (!memberId && surveyAnswer) return "handled";
    const accountIntent = !!intentCommand
      && !refusedCommandPasses(intentCommand.kind, "target" in intentCommand && intentCommand.target.kind === "pending");
    const visitorPlan = !memberId && !kw && memberQuestion(ev.text)?.kind === "solo";
    if (!memberId && app.id === "ntwrk" && turn && e164 && !ev.mediaUrls?.length && (soloEvents || visitorPlan)) {
      const floor = await this.accounts.lowestAge(e164, await this.accounts.personFor(e164));
      if (floor !== undefined && !canJoinApp(floor, app)) return declineAtAge();
      if (await this.people.isSuppressed(this.phoneKey(e164)) || await this.accounts.held(e164)) return "held";
      const answer = publicNetworkAnswer("solo");
      if (answer) await this.direct(rt, ev.from, answer, `sys:${rowId}`, "reply");
      return "join_asked";
    }
    const coldProfileReply = !!profileRead && (app.id === "ntwrk" || !turn);
    if (!memberId && e164 && !ev.mediaUrls?.length && (coldProfileReply || vouchCmd)) {
      const person = await this.accounts.personFor(e164);
      const floor = await this.accounts.lowestAge(e164, person);
      if (floor !== undefined && !canJoinApp(floor, app)) return declineAtAge();
      if (await this.people.isSuppressed(this.phoneKey(e164)) || await this.accounts.held(e164)) return "held";
      const lastConsent = await this.people.lastConsent(e164, app.id);
      if (resolveConsent(lastConsent) === "opted_out") {
        await this.stopHint(rt, app, e164, ev, rowId);
        return vouchCmd ? "member_vouch" : "handled";
      }
      if (!turn) await this.lineAdapter()?.engaged?.(ev.from);
      const { count } = await this.people.hit(`join_ask:${app.id}:${this.phoneKey(e164)}`, DAY, t);
      if (count <= 5) {
        const body = profileRead
          ? (profileRead.decision.intent === "OtherProfile"
            ? "I can only show the profile saved for your own number."
            : "I don't have a profile for your number yet. Want to join (18+)? Just reply with your first name, year born, and zip code or city.")
          : "You're not in The Network yet, so you don't have any vouches set up. Want to join (18+)? Just reply with your first name, year born, and zip code or city.";
        await this.direct(rt, ev.from, body, `sys:${rowId}`, "reply");
      }
      return vouchCmd ? "member_vouch" : "join_asked";
    }
    const enableCategoryRejoin = !memberId && !!e164 && controls && controls.kind === "category" && controls.enable
      && smsDomainCommand(ev.text)?.action === "enable";
    if (!memberId && (profileRead || accountIntent || (controls && !enableCategoryRejoin) || vouchCmd || calendar || travel || travelCancel || soloEvents)) {
      return controls && !enableCategoryRejoin ? "participation_controls" : vouchCmd ? "member_vouch" : calendar ? "calendar_invite" : travel || travelCancel ? "travel_presence" : soloEvents ? "solo_events" : "handled";
    }

    if (kw === "start" && e164) {
      const at = this.consentAt(ev);
      const start = await new PgPeopleStore(this.sql).recordCarrierStart({
        e164, app: app.id, line, state: "opted_in", source: "keyword:start", wording: "START keyword", ref: rowId, at,
      }, this.phoneKey(e164));
      if (start === "under_age") return declineAtAge();
      if (start === "held") return "held";
      if (start === "superseded") {
        this.log(`[inbound] START older than the last STOP (${rt.id}): not opted in`);
        return "handled";
      }
      if (legacyEngagement) await this.lineAdapter()?.engaged?.(ev.from);
      if (turn) turn.consent = { state: "opted_in", scope: "app", app: app.id, at };
    }

    if (route.reportReply === "ambiguous") return "handled";
    if (memberId) {
      const reply = kw === "help" ? app.brand.help : undefined;
      const memberJoinDraft = !kw && e164 && !ev.mediaUrls?.length ? parseJoinWithDraft(ev.text, this.apps) : undefined;
      if (memberJoinDraft && memberJoinDraft.app === app.id && e164) {
        const person = await this.accounts.personFor(e164);
        if (person && await this.accounts.optedIn(app.id, e164)) {
          const m = await this.people.getMembership(person.id, app.id);
          if (m && ["active", "onboarding"].includes(m.state)) {
            await this.people.putMembership({ ...m, profile: { ...m.profile, about: memberJoinDraft.draft } });
            await this.submitProfile(person.id, app.id, e164, memberJoinDraft.draft, { allowOnboardingReply: true });
            return "handled";
          }
        }
      }
      if (!kw && e164 && /^\s*share\W*$/i.test(ev.text)) {
        if (await this.pendingOf(e164, "share", app.id)) return this.share(rt, app, memberId, e164, ev, rowId);
        if (route.shared) {
          const offers = (await Promise.all((await this.memberApps(ev.from)).map(async m => ({ m, offer: await this.pendingOf(e164, "share", m.app) })))).filter(x => x.offer);
          const pick = offers.sort((a, b) => b.offer!.at - a.offer!.at)[0];
          if (pick) {
            const trt = await this.runtimeOfMember(pick.m.app, pick.m.memberId);
            if (trt) {
              if (trt !== rt) await trt.identities();
              const tid = trt.memberOf(ev.from) ?? pick.m.memberId;
              if (turn) { turn.app = pick.m.app; turn.memberId = tid; }
              return this.share(trt, this.apps[pick.m.app], tid, e164, ev, rowId);
            }
          }
        }
      }
      if (!kw && e164 && /^\s*unshare\W*$/i.test(ev.text)) return this.unshare(rt, app, memberId, e164, ev, rowId);
      // The answer to The Network's "what are you looking for?": enroll in the apps they named.
      if (!intentCommand && !controls && !calendar && !travel && !soloEvents && shouldReadLookingFor(!!kw, !!profileRead, app.id === "ntwrk") && e164 && (await this.pendingOf(e164, "looking_for"))) {
        const wants = ev.mediaUrls?.length ? [] : enrollmentApps(ev.text).filter(a => namedOtherApp(a, a !== "ntwrk" && !!this.runtimeFor(a)));
        const answer = !ev.mediaUrls?.length && memberQuestion(ev.text)?.kind;
        if (wants.length || answer === "skip" || answer === "undecided") {
          const settled = await this.people.withLock(`join:${e164}`, async () => {
            const offer = await this.pendingOf(e164, "looking_for", "ntwrk");
            const binding = await this.accounts.activeMembership(this.apps.ntwrk, { e164, personId: null });
            if (!binding || binding.membership.memberId !== memberId || !offer || offer.at > this.consentAt(ev)) return;
            if (await this.accounts.hasActiveSafetyHoldOrQuarantine(binding.person.id)) return;
            // spec/textEnrollment.md, "A current Network member's answer controls other-app enrollment"
            const parent = await this.resolveThreadParent(rt, memberId, ev);
            const matchesOffer = !!parent && parent.startsWith("ask:") && await rt.scoped(async tx => !!(await tx`
              select 1 from network.messages where app_id='ntwrk' and member_id=${memberId} and id=${parent}
                and direction='outbound' and ts >= ${new Date(offer.at)}`).length);
            const otherQuestion = parent === undefined && await rt.readState(n => {
              const current = n.memberList().find(m => m.id === memberId)?.awaiting;
              return !!current && current.kind !== "interview";
            });
            if (!answersServiceOffer(parent !== undefined, matchesOffer, otherQuestion)) return;
            if (!wants.length) {
              if (answer === "skip") {
                const existingExplicit = new Map(
                  (await this.people.listMemberDomains(binding.person.id))
                    .filter(d => d.source !== "membership_fallback")
                    .map(d => [d.domain, d]),
                );
                const { effective: skipAge } = await this.accounts.knownAges(e164, binding.person);
                const skipDomains = defaultDomainsForBrand("ntwrk", skipAge ?? ADULT_AGE);
                const skipAt = this.clock.now();
                for (const domain of skipDomains.length ? skipDomains : DOMAIN_IDS) {
                  const cur = existingExplicit.get(domain);
                  if (cur && (cur.enabled || cur.source === "leave" || cur.source === "age_lowered")) continue;
                  await this.people.setMemberDomain({
                    personId: binding.person.id,
                    domain,
                    enabled: false,
                    originBrand: "ntwrk",
                    source: "looking_for_skip",
                    at: skipAt,
                  });
                }
                await this.people.deletePending(this.phoneKey(e164), "looking_for", "ntwrk");
                await rt.unitOfWork(n => { n.markOnboarded(memberId); });
              }
              if (turn) {
                turn.serviceChoiceAnswered = true;
                return;
              }
              return rt.unitOfWork(async n => {
                const body = await rt.scoped(tx => this.membershipReply(tx, rt, memberId, e164, ev.text, n.matchingEnabled()));
                if (!body) return "handled" as const;
                rt.unit.inbound = { id: rowId, member_id: memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(this.clock.now()) };
                const links = body.includes("https://ntwrk.party/connect") ? ["https://ntwrk.party/connect"] : [];
                rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "membership_status", links);
                return "handled" as const;
              });
            }
            return this.enroll(rt, memberId, e164, wants, ev, rowId);
          });
          if (settled) return settled;
        }
      }
      const domainCmd = !kw && !leavingId && !profileRead && !intentCommand && !calendar && !travel && !soloEvents
        && !factCommand && !gatheringRsvp && !gatheringFollowup && !surveyAnswer
        && !threadRead && (!controls || controls.kind === "category") && !this.namedApp(ev.text) && e164
        ? smsDomainCommand(ev.text)
        : null;
      if (domainCmd && e164) {
        const domainOutcome = await this.handleDomainCommand(rt, app, memberId, e164, domainCmd, ev, rowId);
        if (domainOutcome) return domainOutcome;
      }
      // After STOP the member's texts still reach the Network (a report is never dropped), but its replies are
      // refused: the person gets one hint instead (founder decision 2026-10-11, #22).
      if (!kw && e164 && !controls && !calendar && !surveyAnswer) await this.stopHint(rt, app, e164, ev, rowId);
      if (route.requested) await rt.unitOfWork(n => { n.markOnboarded(memberId); });
      const out = await this.memberMessage(rt, memberId, ev, rowId, kw, reply, true, route.reportReply);
      if (e164) await rt.projectRecordedAges(memberId);
      if (route.requested) await rt.unitOfWork(n => { n.markHandedOver(memberId); });
      return out;
    }

    // Not a member of this app. Nothing is stored about them unless they join (age check passed).
    if (!e164) { this.log(`[inbound] unknown sender (not a phone), ${ev.text.length} chars, not stored`); return "unknown_sender"; }
    if (kw === "help") { await this.direct(rt, ev.from, app.brand.help, `sys:${rowId}`, "compliance"); return "handled"; }
    // One text join per phone at a time (the same lock as a web join). In a signed turn, a person who is not a
    // member of any app first gets the one-time Eliza notice, then the normal join flow.
    return this.people.withLock(`join:${e164}`, async () => {
      await this.elizaNotice(app, e164, ev, rowId);
      const out = await this.join(rt, app, e164, ev, rowId, route);
      // The join question to someone who sent STOP is refused at send time: they get the one hint instead.
      if (out === "join_asked" && !kw) await this.stopHint(rt, app, e164, ev, rowId);
      // Under the join age: nothing is kept, the notice row included (the phone's age floor keeps a later notice away).
      const turn = this.inboundTurn();
      if (out === "under_age" && turn) await this.sql.begin(async tx => {
        await this.inbox.discardFirstContactNotice(tx, turn);
        await tx`delete from platform.eliza_notices where phone_hash = ${this.noticeKey(e164)}`;
      });
      return out;
    });
  }

  /**
   * A person whose last consent event for this app is an opt-out texted again (not a keyword): one short
   * compliance reply saying how to resume, at most once in 30 days per number and app. Not for a number that
   * erased everything (suppressed) or a banned one: those stay quiet.
   */
  private async stopHint(rt: NetworkRuntime, app: AppInfo, e164: string, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string): Promise<void> {
    const key = this.phoneKey(e164);
    const lastConsent = await this.people.lastConsent(e164, app.id);
    if (resolveConsent(lastConsent) !== "opted_out" || (await this.people.isSuppressed(key))) return;
    if (await this.people.isBanned(key, (await this.people.findPhone(e164))?.personId ?? null)) return;
    const { ok } = await this.people.hit(`stop_hint:${app.id}:${key}`, stopHintWindowMs, this.clock.now(), { minGapMs: stopHintWindowMs });
    if (ok) {
      const hint = isAppScopedLeaveOptOut(lastConsent) ? app.brand.leftHint : app.brand.stoppedHint;
      await this.direct(rt, ev.from, hint, `stop-hint:${rowId}`, "compliance");
    }
  }

  private noticeKey(e164: string) { return keyedHash(this.hashKey, `eliza_notice:${e164}`); }

  /**
   * The approved one-time notice on the eliza.app line (README "The Eliza seam").
   * Only in a signed turn, only for a number that is not a member of any app,
   * once per number: the Inbox stores a keyed hash and time when it commits the reply containing the notice.
   * A failed turn leaves the key available. A banned number
   * and an age under the join age (stated now, pending, or on the phone's age floor) get no notice: the
   * join flow answers them as before. The TurnRequest has no "known eliza.app user" flag, so every such
   * first contact gets it. It enrolls nobody: joining still needs the age check and the opt-in.
   */
  private async elizaNotice(app: AppInfo, e164: string, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string): Promise<void> {
    if (this.env.NETWORK_ELIZA_TAKEOVER_NOTICE !== "1") return;
    const turn = this.inboundTurn();
    let nonMember = !!turn && (await this.memberApps(e164)).length === 0;
    for (const other of this.runtimes.values()) {
      if (!nonMember) break;
      await other.identities();
      nonMember = !other.memberOf(e164);
    }
    const person = nonMember ? await this.accounts.personFor(e164) : undefined;
    const banned = nonMember && await this.accounts.banned(e164, person);
    if (!turn || !firstContactMayCheckAge(true, nonMember, banned)) return;
    let pending = await this.pendingOf(e164, "join");
    if (pending && !pendingMatchesApp(pending.app, app.id)) pending = undefined;
    const noticeDayKey = BirthDay.earliestDayKeyOf(this.clock.now());
    const noticeSaid = pendingJoinAnswer(ev.text, this.appWords(), noticeDayKey, pending);
    const age = noticeSaid.age ?? pending?.age ?? undefined;
    const floor = await this.accounts.lowestAge(e164, person);
    if (!firstContactNoticeAllowed(true, nonMember, banned,
      age === undefined || joinAgeCheck(age, floor, app).ok, floor === undefined || canJoin(floor))) return;
    const phoneHash = this.noticeKey(e164), replyId = `notice:${rowId}`;
    await this.sql.begin(async tx => {
      if ((await tx`select 1 from platform.eliza_notices where phone_hash = ${phoneHash}`).length) return;
      turn.firstContactNotice = { phoneHash, replyId };
      await this.inbox.collect(tx, [{ id: replyId, body: ELIZA_NOTICE, kind: "compliance" }]);
    });
  }

  /**
   * The profile a person gave their own AI agent, sent through the MCP server's submit_profile
   * (founder decision 10): delivered to their member on this app with source "mcp", so the Network
   * reads it with the same rules (wants, interests, availability, an age that can only lower, minors
   * and abuse) but never takes it as the member's answer: not a yes to a probe, not a cancel of a
   * booked date, not a block or a report (InboundMessage.source). Only for a live membership; it
   * never creates a member. The text is the member's.
   */
  async submitProfile(
    personId: string,
    appId: AppId,
    e164: string,
    text: string,
    options?: { allowOnboardingReply?: boolean; extras?: SubmitProfileExtras },
  ): Promise<"accepted" | "not_member"> {
    const m = await this.people.getMembership(personId, appId);
    const rt = m && await this.runtimeOfMember(appId, m.memberId);
    if (!m || !rt || !["active", "onboarding"].includes(m.state)) return "not_member";
    if (await this.accounts.banned(e164)) return "not_member";
    const t = this.clock.now(), rowId = `agent_${randomUUID()}`;
    const redLines = extractRedLineTags(text);
    let storedRedLines: readonly string[] | undefined;
    if (redLines.length) {
      storedRedLines = await this.persistMcpRedLines(rt, m, redLines, t);
    }
    if (!redLines.includes("severe_allergen") && allergyRetracted(text)) {
      await this.clearMcpAllergyRedLine(rt, m, storedRedLines);
    }
    const extras = options?.extras;
    if (extras && (extras.tags?.length || extras.removeTags?.length || extras.listingDraft)) {
      const person = await this.people.getPerson(personId);
      const age = await this.accounts.lowestAge(e164, person);
      const minorSignal = await this.people.minorSignalOpen(personId);
      const minor = age === undefined || !canBeMatched(age) || minorSignal;
      const safetyHeld = await this.accounts.hasActiveSafetyHoldOrQuarantine(personId);
      const lane: TagLaneContext = appId === "love" ? "Love" : appId === "career" ? "Hire" : "Friend";
      const nowDate = new Date(t);
      const removeIds = (extras.removeTags ?? [])
        .map(raw => canonicalizeTagInput(raw)?.tagId ?? raw.trim().toLowerCase())
        .filter(Boolean);
      if (removeIds.length) {
        await rt.store.withLock(() => rt.scoped(async tx => {
          await tx`delete from network.entity_tags
            where app_id = ${appId} and member_id = ${m.memberId} and entity_type = 'member'
              and tag_id = any(${tx.array(removeIds, "TEXT")})`;
          for (const tagId of new Set(removeIds)) {
            if (TAG_BY_ID.has(tagId)) await rt.clearMemberTagProjections(tx, m.memberId as MemberId, tagId);
          }
        }));
      }
      await rt.scoped(async tx => {
        if (extras.tags?.length) {
          for (const raw of extras.tags.slice(0, 20)) {
            const resolved = canonicalizeTagInput(raw);
            if (!resolved) continue;
            const node = TAG_BY_ID.get(resolved.tagId);
            if (!node) continue;
            if (!isTagAllowedInContext(node.id, lane, "soft", "explicit_user", minor, false)) continue;
            await tx`insert into network.entity_tags
                (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
              values (${appId}, ${m.memberId}, 'member', ${m.memberId}, ${node.id}, ${node.facet}, 'has', 'soft', ${privacyScopeForTag(node.id)}, 'explicit_user', 1000, true, ${nowDate}, ${nowDate})
              on conflict (app_id, entity_type, entity_id, tag_id, polarity) do update set
                confirmed_by_member = true, provenance = 'explicit_user', confidence_pm = 1000, updated_at = excluded.updated_at`;
          }
        }
        if (extras.listingDraft && appId === "ntwrk" && !minor && !safetyHeld && age !== undefined) {
          const safetyProblem = await exchangeMemberSafetyProblem(tx, m.personId);
          if (!safetyProblem) {
            const draft = extras.listingDraft;
            const city: City = isCity(rt.city) ? rt.city : "nyc";
            const subCategory = (draft.subCategory ?? (draft.category === "housing" ? "housing_apt" : draft.category === "rentals" ? "rentals_gear" : draft.category === "services" ? "services_general" : draft.category === "community_adult" ? "community_adult" : "items_general")) as ExchangeSubCategory;
            const qualityBand = await resolveMemberQualityBand(tx, m.memberId as MemberId);
            await createExchangeItem(tx, {
              memberId: m.memberId as MemberId,
              memberAge: age,
              qualityBand,
              draft: {
                side: draft.side,
                category: draft.category,
                subCategory,
                mode: draft.mode,
                title: draft.title.slice(0, 120),
                summary: draft.summary.slice(0, 400),
                city,
                ...(draft.neighborhood ? { neighborhood: draft.neighborhood } : {}),
                priceCents: draft.priceCents ?? null,
                tags: draft.tags ?? [],
                sharedRoommateGenderPref: null,
                ttlMs: defaultExchangeTtlMs(subCategory, draft.mode),
              },
              status: "draft",
              now: t,
            }).catch(() => {});
          }
        }
      }).catch(e => this.log(`[mcp] profile extras failed: ${(e as Error).message}`));
    }
    const ev: Extract<ChannelEvent, { kind: "message" }> = {
      kind: "message", channel: "imessage" as never, messageId: rowId, from: e164, to: null, chatId: e164, isGroup: false, text, mediaUrls: [], transport: "imessage" as never, receivedAt: t,
    };
    const trimmedAbout = text.trim().slice(0, 1200);
    const latestMembership = (await this.people.getMembership(personId, appId)) ?? m;
    if (trimmedAbout && trimmedAbout !== latestMembership.profile.about) {
      await this.people.putMembership({ ...latestMembership, profile: { ...latestMembership.profile, about: trimmedAbout } }).catch(() => {});
    }
    await this.memberMessage(rt, m.memberId as MemberId, ev, rowId, undefined, undefined, false, undefined, options?.allowOnboardingReply);
    await rt.projectRecordedAges(m.memberId as MemberId);
    const personForSync = await this.people.getPerson(personId);
    const syncAge = (await this.accounts.lowestAge(e164, personForSync)) ?? ADULT_AGE;
    const addedTagIds = (extras?.tags ?? []).map(raw => canonicalizeTagInput(raw)?.tagId).filter((x): x is string => Boolean(x));
    const removedTagIds = (extras?.removeTags ?? []).map(raw => canonicalizeTagInput(raw)?.tagId ?? raw.trim().toLowerCase()).filter(Boolean);
    if (redLines.length || removedTagIds.length) {
      await propagateSharedUpdateToEnabledLanes(this.unifiedProfileDeps(), personId, appId, syncAge, {
        ...(redLines.length ? { redLines: { values: redLines, mode: "merge" } } : {}),
        ...(removedTagIds.length ? { removeTags: removedTagIds } : {}),
      });
    }
    if (removedTagIds.length) await dropSharedTags(this.sharedGroupDeps(), personId, removedTagIds, appId);
    if (addedTagIds.length) {
      await shareExplicitTagsWithGroups(this.sharedGroupDeps(), appId, e164, addedTagIds)
        .catch(e => this.log(`[groups] explicit profile tags not shared: ${(e as Error).message}`));
    }
    return "accepted";
  }

  private async persistMcpRedLines(rt: NetworkRuntime, m: Membership, redLines: readonly string[], at: number): Promise<string[]> {
    const now = new Date(at);
    const unique = [...new Set(redLines.map(t => t.trim().toLowerCase()).filter(Boolean))].sort();
    const prior = Array.isArray(m.profile.redLines) ? m.profile.redLines.filter((x): x is string => typeof x === "string") : [];
    if (!unique.length) return prior;
    await rt.scoped(async tx => {
      for (const tag of unique) {
        const facetId = `${m.memberId}:mcp:redline:${tag}`;
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
          values (${rt.app.id}, ${facetId}, ${m.memberId}, 'boundary', ${tag}, ${tx.array([tag], "TEXT")}, 'agent_private', 'said', 'ai_memory', 'confirmed', 1, ${now}, ${now})
          on conflict (id) do update set value=excluded.value, tags=excluded.tags, privacy_scope='agent_private', provenance='said', source='ai_memory', status='confirmed', valid_to=null, observed_at=${now}`;
      }
    });
    const merged = [...new Set([...prior, ...unique])].sort();
    if (merged.length !== prior.length || merged.some((v, i) => v !== prior[i])) {
      await this.people.putMembership({ ...m, profile: { ...m.profile, redLines: merged } });
    }
    return merged;
  }

  private async clearMcpAllergyRedLine(rt: NetworkRuntime, m: Membership, storedRedLines?: readonly string[]): Promise<void> {
    await rt.scoped(async tx => {
      await tx`delete from network.facets where app_id=${rt.app.id} and member_id=${m.memberId} and id=${`${m.memberId}:mcp:redline:severe_allergen`}`;
    });
    const prior = storedRedLines ? [...storedRedLines] : Array.isArray(m.profile.redLines) ? m.profile.redLines.filter((x): x is string => typeof x === "string") : [];
    const next = prior.filter(tag => tag !== "severe_allergen");
    if (next.length !== prior.length) {
      await this.people.putMembership({ ...m, profile: { ...m.profile, redLines: next } });
    }
  }

  async memberRedLines(personId: string, appId: AppId, e164: string): Promise<string[]> {
    const member = await this.ownMember(personId, appId, e164);
    if (!member) return [];
    const rows = await member.rt.scoped(tx => tx<{ tags: string[] }[]>`select tags from network.facets
      where app_id=${appId} and member_id=${member.memberId} and status='confirmed' and privacy_scope='agent_private'
        and kind='boundary' and (valid_to is null or valid_to > ${new Date(this.clock.now())})`);
    const fromFacets = rows.flatMap(r => Array.isArray(r.tags) ? r.tags : []);
    const fromProfile = Array.isArray(member.own.membership.profile.redLines)
      ? member.own.membership.profile.redLines.filter((x): x is string => typeof x === "string")
      : [];
    return [...new Set([...fromProfile, ...fromFacets])].sort();
  }

  async setMemberAvailability(
    appId: AppId,
    personId: string,
    phoneKey: string,
    input: { days?: string[]; windows?: string[]; quietHours?: { start: string; end: string }; timezone?: string; notes?: string },
  ): Promise<{ ok: boolean; summary?: string; error?: string }> {
    const who = await this.accounts.byPhoneHash(phoneKey);
    if (!who || who.person.id !== personId) return { ok: false, error: "not_member" };
    if (await this.accounts.banned(who.e164, who.person)) return { ok: false, error: "not_member" };
    if (resolveConsent(await this.people.lastConsent(who.e164, appId)) === "opted_out") return { ok: false, error: "stopped" };
    const member = await this.ownMember(personId, appId, who.e164);
    if (!member) return { ok: false, error: "not_member" };
    const now = this.clock.now();
    const res = await member.rt.unitOfWork(net => net.setMemberAvailability(member.memberId, input, now));
    if (!res.ok) return { ok: false, error: res.error ?? "invalid_availability" };
    await member.rt.scoped(async tx => {
      if (res.quietHours) {
        const patch = { quietHours: res.quietHours };
        const saved = await tx`update network.members set prefs=coalesce(prefs, '{}'::jsonb) || ${patch}::jsonb
          where app_id=${appId} and id=${member.memberId} and (coalesce(prefs, '{}'::jsonb) || ${patch}::jsonb) is distinct from prefs returning id`;
        if (saved.length) {
          await tx`insert into network.events(app_id, at, actor_type, actor_id, type, object_type, object_id, payload)
            values (${appId}, ${new Date(now)}, 'member', ${member.memberId}, 'member_preferences_changed', 'member', ${member.memberId}, ${patch}::jsonb)`;
        }
      }
      if (res.tags?.length) {
        const facetId = `${member.memberId}:mcp:availability`;
        const summaryText = res.summary ?? res.tags.join(", ");
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
          values (${appId}, ${facetId}, ${member.memberId}, 'availability_pattern', ${summaryText}, ${tx.array(res.tags, "TEXT")}, 'agent_private', 'said', 'ai_memory', 'confirmed', 1, ${new Date(now)}, ${new Date(now)})
          on conflict (id) do update set value=excluded.value, tags=excluded.tags, privacy_scope='agent_private', provenance='said', source='ai_memory', status='confirmed', valid_to=null, observed_at=${new Date(now)}`;
      }
    });
    const availAge = (await this.accounts.lowestAge(who.e164, who.person)) ?? ADULT_AGE;
    await propagateSharedUpdateToEnabledLanes(this.unifiedProfileDeps(), personId, appId, availAge, {
      ...(res.quietHours ? { quietHours: res.quietHours } : {}),
      ...(res.tags?.length ? { availability: { value: res.summary ?? res.tags.join(", "), tags: res.tags } } : {}),
    });
    return { ok: true, ...(res.summary ? { summary: res.summary } : {}) };
  }

  async setMemberRedLines(
    appId: AppId,
    personId: string,
    phoneKey: string,
    input: { redLines: string[]; mode?: "merge" | "replace" },
  ): Promise<{ ok: boolean; redLines?: string[]; error?: string }> {
    const who = await this.accounts.byPhoneHash(phoneKey);
    if (!who || who.person.id !== personId) return { ok: false, error: "not_member" };
    if (await this.accounts.banned(who.e164, who.person)) return { ok: false, error: "not_member" };
    if (resolveConsent(await this.people.lastConsent(who.e164, appId)) === "opted_out") return { ok: false, error: "stopped" };
    const member = await this.ownMember(personId, appId, who.e164);
    if (!member) return { ok: false, error: "not_member" };
    const mode = input.mode === "replace" ? "replace" : "merge";
    const now = this.clock.now();
    const res = await member.rt.unitOfWork(net => net.setMemberRedLines(member.memberId, input.redLines ?? [], mode));
    if (!res.ok) return { ok: false, error: res.error ?? "invalid_red_lines" };
    const finalRedLines = res.redLines ?? [];
    await member.rt.scoped(async tx => {
      if (mode === "replace") {
        await tx`delete from network.facets where app_id=${appId} and member_id=${member.memberId} and kind='boundary' and id like ${`${member.memberId}:mcp:redline:%`}`;
      }
      for (const tag of finalRedLines) {
        const facetId = `${member.memberId}:mcp:redline:${tag}`;
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
          values (${appId}, ${facetId}, ${member.memberId}, 'boundary', ${tag}, ${tx.array([tag], "TEXT")}, 'agent_private', 'said', 'ai_memory', 'confirmed', 1, ${new Date(now)}, ${new Date(now)})
          on conflict (id) do update set value=excluded.value, tags=excluded.tags, privacy_scope='agent_private', provenance='said', source='ai_memory', status='confirmed', valid_to=null, observed_at=${new Date(now)}`;
      }
    });
    const m = member.own.membership;
    const prior = Array.isArray(m.profile.redLines) ? m.profile.redLines.filter((x): x is string => typeof x === "string") : [];
    const nextProfileRedLines = mode === "replace"
      ? [...finalRedLines]
      : [...new Set([...prior, ...finalRedLines])].sort();
    await this.people.putMembership({ ...m, profile: { ...m.profile, redLines: nextProfileRedLines } });
    const redLineAge = (await this.accounts.lowestAge(who.e164, who.person)) ?? ADULT_AGE;
    await propagateSharedUpdateToEnabledLanes(this.unifiedProfileDeps(), personId, appId, redLineAge, {
      redLines: { values: finalRedLines, mode },
    });
    return { ok: true, redLines: nextProfileRedLines };
  }

  calendarLinkFor(
    appId: AppId,
    opp: Pick<Parameters<NonNullable<NetworkOptions["calendarLinkFor"]>>[0], "id" | "stage" | "meetingAt" | "venue" | "workIntro" | "seat" | "scheduleRevision">,
    recipientId: MemberId,
  ): string | undefined {
    const app = this.apps[appId];
    if (!app || opp.stage !== "scheduled") return undefined;
    const isVideo = opp.workIntro?.channel === "ScheduledVideo";
    const startMs = isVideo ? (opp.workIntro?.videoSlotAt ?? opp.meetingAt) : opp.meetingAt;
    if (startMs === undefined) return undefined;
    if (isVideo) {
      if (!opp.workIntro?.videoUrl?.trim()) return undefined;
    } else if (!opp.venue?.trim() || opp.workIntro || opp.seat) {
      return undefined;
    }
    const exp = Math.floor(startMs) + 4 * HOUR;
    const token = signCalendarToken({
      app: appId,
      oppId: opp.id,
      memberId: recipientId,
      exp,
      rev: opp.scheduleRevision ?? 0,
    }, this.calendarTokenKey);
    return `${this.siteOrigin(app)}/cal/${token}.ics`;
  }

  async renderCalendarIcs(token: string, now = this.clock.now()): Promise<Response> {
    const securityHeaders = {
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    const notFound = () => Response.json({ ok: false, error: "not_found" }, { status: 404, headers: securityHeaders });
    const payload = verifyCalendarToken(token, this.calendarTokenKey, now);
    if (!payload || !isAppId(payload.app)) return notFound();
    const app = this.apps[payload.app];
    const rt = await this.runtimeOfMember(payload.app, payload.memberId);
    if (!app || !rt) return notFound();
    const event = await rt.readState(net => net.calendarEventFor(payload.oppId, payload.memberId as MemberId));
    if (!event) return notFound();
    if (payload.rev !== undefined && event.revision !== payload.rev) return notFound();
    if (now >= event.startMs + 4 * HOUR) return notFound();
    if (event.videoUrl && !isValidWorkVideoLink(event.videoUrl)) return notFound();
    const uid = `${createHash("sha256").update(`${publicAppId(payload.app)}:${payload.oppId}:${payload.memberId}`).digest("hex").slice(0, 32)}@${app.domain}`;
    const summary = event.videoUrl ? `${app.name} video intro` : `${app.name} meetup`;
    const location = event.videoUrl ?? [event.venue, event.venueArea].filter(Boolean).join(", ");
    const description = "Reply in your message thread if your plans change.";
    let ics: string;
    try {
      ics = buildMeetupIcs({
        uid,
        dtstampMs: now,
        startMs: event.startMs,
        ...(event.endMs !== undefined ? { endMs: event.endMs } : {}),
        summary,
        location,
        description,
        sequence: event.revision,
        leakOptions: { ...event.leakSources, ...(event.videoUrl ? { contactAllow: [event.videoUrl] } : { allow: [location] }) },
      });
    } catch (err) {
      if (err instanceof MeetupIcsLeakError) return notFound();
      throw err;
    }
    return new Response(ics, {
      status: 200,
      headers: {
        ...securityHeaders,
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": 'inline; filename="meetup.ics"',
      },
    });
  }

  async mcpLeakContext(personId: string, appId: AppId, e164: string): Promise<LeakContext | undefined> {
    const member = await this.ownMember(personId, appId, e164);
    if (!member) return { forbidden: [e164, personId] };
    const rows = await member.rt.scoped(tx => tx<{ value: string }[]>`select value from network.facets
      where app_id=${appId} and member_id<>${member.memberId} and status='confirmed' and privacy_scope='agent_private'
        and length(trim(value)) >= 6
      order by observed_at desc nulls last, id
      limit 100`);
    const facts = [...new Set(
      rows
        .map(r => r.value.trim())
        .filter(v => v.split(/\s+/).length >= 2),
    )];
    return {
      forbidden: [e164, personId],
      ...(facts.length ? { facts } : {}),
    };
  }

  private async photoMember(personId: string, appId: AppId, phone?: string): Promise<string | undefined> {
    const e164 = phone ?? (await this.sql<{ e164: string }[]>`select e164 from platform.phone_identities
      where person_id=${personId}::uuid and hold is null order by verified_at desc, e164 limit 1`)[0]?.e164;
    if (!e164) return undefined;
    const person = await this.accounts.personFor(e164);
    const app = this.apps[appId];
    if (!person || person.id !== personId || !app || !PHOTO_APPS.includes(appId) || await this.accounts.banned(e164, person)) return undefined;
    if (resolveConsent(await this.people.lastConsent(e164, appId)) === "opted_out") return undefined;
    return (await this.accounts.activeMembership(app, { e164, personId }))?.membership.memberId;
  }

  async photoHoldings(personId: string, appId: AppId, e164: string): Promise<PhotoHoldingsView | undefined> {
    const memberId = await this.photoMember(personId, appId, e164);
    return memberId ? this.photoRelayFlow.holdings(personId, appId, memberId) : undefined;
  }

  async photoRequest(personId: string, appId: AppId, e164: string, words: string): Promise<{ status: PhotoRequestStatus; text: string }> {
    const memberId = await this.photoMember(personId, appId, e164);
    return memberId ? this.photoRelayFlow.connector({ app: appId, personId, memberId, words }) : { status: "unavailable", text: PHOTO_RELAY_TEXT.unavailable };
  }

  private async ownMember(personId: string, appId: AppId, e164: string) {
    const app = this.apps[appId];
    const own = app && await this.accounts.activeMembership(app, { e164, personId });
    const rt = own && await this.runtimeOfMember(appId, own.membership.memberId);
    return app && own && rt ? { app, own, rt, memberId: own.membership.memberId as MemberId } : undefined;
  }

  async lookingFor(personId: string, appId: AppId, e164: string): Promise<StandingView | undefined> {
    const member = await this.ownMember(personId, appId, e164);
    return member?.rt.readState(n => n.standingView(member.memberId));
  }

  async minorNotice(personId: string, appId: AppId, e164: string): Promise<MinorNotice | undefined> {
    const member = await this.ownMember(personId, appId, e164);
    return member?.rt.readState(n => n.minorNoticeOf(member.memberId));
  }

  async changeLookingFor(personId: string, appId: AppId, e164: string, grantId: string, ref: string, change: "pause" | "resume"):
    Promise<AgentStandingResult | { kind: "refused"; reason: AgentStandingRefused["reason"] }> {
    if (!this.apps[appId]) return { kind: "refused", reason: "not_member" };
    if (resolveConsent(await this.people.lastConsent(e164, appId)) === "opted_out") return { kind: "refused", reason: "texts_off" };
    const member = await this.ownMember(personId, appId, e164);
    if (!member) return { kind: "refused", reason: "not_member" };
    const { app, own, rt, memberId } = member;
    const minorSignal = await this.people.minorSignalOpen(personId);
    const adult = canBeMatched(await this.accounts.lowestAge(e164, own.person)) && !minorSignal;
    const exRef = canonicalExchangeRef(ref);
    if (exRef && appId === "ntwrk") {
      if (!adult) return { kind: "refused", reason: "adults_only" };
      if (await this.accounts.hasActiveSafetyHoldOrQuarantine(personId)) return { kind: "refused", reason: "closed" };
      const refuseExchange = (reason: string): AgentStandingRefused["reason"] => reason === "minor_signal"
        ? "adults_only"
        : reason === "not_found"
          ? "unknown_ref"
          : reason === "draft_requires_thread_publish"
            ? "posting"
            : "closed";
      const now = this.clock.now();
      const target = change === "pause" ? "paused" : "active";
      const found = await rt.scoped(async tx => {
        const safetyProblem = await exchangeMemberSafetyProblem(tx, own.person.id);
        if (safetyProblem) return { ok: false as const, reason: safetyProblem };
        const existing = await getExchangeItemByRef(tx, exRef, memberId);
        if (!existing) return { ok: false as const, reason: "not_found" };
        return { ok: true as const, item: existing };
      });
      if (!found.ok) return { kind: "refused", reason: refuseExchange(found.reason) };
      const entryOf = (status: "paused" | "active") => ({
        ref: found.item.ref,
        number: 1,
        kind: "posting" as const,
        summary: found.item.title,
        status,
        inProgress: false,
        endsAt: found.item.expiresAt,
      });
      if (found.item.status === "draft") return { kind: "refused", reason: "posting" };
      if (found.item.status === target) return { kind: "unchanged", entry: entryOf(target) };
      if (found.item.status !== "active" && found.item.status !== "paused") return { kind: "refused", reason: "closed" };
      const body = change === "pause"
        ? `Your assistant paused listing ${exRef}. Reply "resume ${exRef}" to turn it back on.`
        : `Your assistant turned listing ${exRef} back on. Reply "pause ${exRef}" to pause it again.`;
      try {
        return await rt.unitOfWork(n => {
          if (n.memberList().find(m => m.id === memberId)?.optedOut) return { kind: "refused", reason: "texts_off" } as const;
          if (!n.claimAgentChange(memberId, change)) return { kind: "refused", reason: "daily_limit" } as const;
          if (!rt.guardedSystemReply(memberId, rt.uniqueId(`agent-standing:${grantId}:${ref}:${change}:${this.clock.now()}`), body, "agent_standing_confirmation", [exRef]))
            throw new AgentStandingRefused("texts_off");
          rt.unit.memberCommand = async tx => {
            if (await ledgerOptedOut(tx, e164, appId)) throw new AgentStandingRefused("texts_off");
            if (!(await memberCommandOwner(tx, this.accountsFor(tx), { app, memberId, e164 }))?.member) throw new AgentStandingRefused("not_member");
            const safetyProblem = await exchangeMemberSafetyProblem(tx, own.person.id);
            if (safetyProblem) throw new AgentStandingRefused(refuseExchange(safetyProblem));
            await tx`select pg_advisory_xact_lock(hashtext(${`exchange:${memberId}`}))`;
            if ((await getExchangeItemByRef(tx, exRef, memberId))?.status === target) throw new AgentStandingUnchanged();
            const qualityBand = await resolveMemberQualityBand(tx, memberId);
            const updated = await updateExchangeItemStatus(tx, exRef, memberId, target, now, qualityBand);
            if (!updated.ok) throw new AgentStandingRefused(refuseExchange(updated.reason));
          };
          return { kind: "applied", entry: entryOf(target), notice: body } as const;
        });
      } catch (e) {
        if (e instanceof AgentStandingUnchanged) return { kind: "unchanged", entry: entryOf(target) };
        if (e instanceof AgentStandingRefused) return { kind: "refused", reason: e.reason };
        throw e;
      }
    }
    try {
      return await rt.unitOfWork(n => {
        if (n.memberList().find(m => m.id === memberId)?.optedOut) return { kind: "refused", reason: "texts_off" } as const;
        const result = n.agentStandingChange(memberId, ref, change, adult, `grant:${grantId}`);
        if (result.kind !== "applied") return result;
        if (!rt.guardedSystemReply(memberId, rt.uniqueId(`agent-standing:${grantId}:${ref}:${change}:${this.clock.now()}`), result.notice, "agent_standing_confirmation"))
          throw new Error("agent_standing_notice_refused");
        rt.unit.memberCommand = async tx => {
          if (await ledgerOptedOut(tx, e164, appId)) throw new AgentStandingRefused("texts_off");
          if (!(await memberCommandOwner(tx, this.accountsFor(tx), { app, memberId, e164 }))?.member) throw new AgentStandingRefused("not_member");
        };
        return result;
      });
    } catch (e) {
      if (e instanceof AgentStandingRefused) return { kind: "refused", reason: e.reason };
      throw e;
    }
  }

  /** A member's message (or keyword) as one unit of work on their app's network. */
  private async memberMessage(rt: NetworkRuntime, memberId: MemberId, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string, kw: ReturnType<typeof platformKeyword>, systemReply?: string, fromThread = true, reportReply?: SharedReportChoiceOwner, allowOnboardingReply = false): Promise<InboundOutcome> {
    const provider = this.venueProvider;
    const soloRequest = provider && !kw && fromThread && rt.signedMemberTurn(memberId, rowId) && soloConciergeRequest(ev.text);
    const e164 = soloRequest && normalizePhone(ev.from);
    if (provider && soloRequest && e164) {
      try {
        const now = this.clock.now();
        const plan = await rt.scoped(tx => readSoloConciergePlan(tx, this.accountsFor(tx), { app: rt.app, memberId, e164 }, soloRequest, now, ev.receivedAt));
        if (plan?.kind === "venue" && canBeMatched(plan.request.members[0]!.age)) {
          await provider.pickVerifiedPrimaryAndBackup(plan.request, {
            appId: rt.app.id, nowMs: now, fallbackVenues: soloVenueFallbacks(plan.request.city),
            requireFresh: true, signal: AbortSignal.timeout(3_000),
          });
        }
      } catch {
        this.log(`[venues] solo provider refresh unavailable for ${rt.id}`);
      }
    }
    // Not from the thread: a profile from the member's AI assistant, learned but never an answer (InboundMessage.source).
    const out = await this.memberUnit(rt, memberId, ev, rowId, kw, systemReply, !fromThread, reportReply, allowOnboardingReply);
    if (fromThread && (out === "handled" || out === "open") && !kw && !extractRedLineTags(ev.text).includes("severe_allergen") && allergyRetracted(ev.text)) {
      const personId = await this.personOfMember(rt, memberId);
      const membership = personId ? await this.people.getMembership(personId, rt.app.id) : undefined;
      if (membership && ["active", "onboarding"].includes(membership.state)) {
        await this.clearMcpAllergyRedLine(rt, membership);
      }
    }
    if (out === "member_vouch") {
      for (const runtime of this.runtimes.values()) runtime.invalidateSnapshotCache();
    }
    if (out === "handled") {
      await this.syncAutoSafetyQuarantine(rt, memberId).catch(e => this.log(`[safety] quarantine sync failed (${rt.id}): ${(e as Error).message}`));
    }
    // The member wrote in the thread: pending notify deliveries count as acted on (an assistant's submit_profile does not).
    if ((out === "handled" || out === "member_invitation" || out === "member_invitation_review" || out === "member_invitation_delivery" || out === "bounded_home_help")
      && fromThread && this.notify && kw !== "stop" && kw !== "stop_all" && !profileReadRequest(ev.text, this.apps)) {
      const personId = await this.personOfMember(rt, memberId);
      if (personId) await this.notify.threadReply(personId, ev.transport === "sms" ? "sms" : "imessage", this.clock.now()).catch(e => this.log(`[notify] thread reply not recorded: ${(e as Error).message}`));
    }
    return out;
  }

  /** Reused on delivery replay so an earlier read cannot speak for a changed account or switch. */
  private async membershipReply(tx: SQL, rt: NetworkRuntime, memberId: MemberId, e164: string, text: string, matching: boolean) {
    const binding = await memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164 });
    if (!binding?.member || this.runtimeForHome(rt.app.id, binding.member.home_city) !== rt) return;
    const question = memberQuestion(text);
    const paused = effectiveParticipation(binding.member, this.clock.now()).state === "paused";
    const regionOn = (rt.matchingAllowed && matching && binding.member.home_city === rt.city)
      || (rt.app.id === "ntwrk" && this.anyLaneMatchingLive(binding.member.home_city ?? rt.city));
    if (question?.kind === "skip" || question?.kind === "undecided") {
      const age = await this.accountsFor(tx).lowestAge(e164, binding.person);
      if (!canBeMatched(age)) {
        return question.kind === "skip"
          ? "All good — you're in The Network without joining a lane yet. Everything stays private, and you can chat with me here anytime or say friends later."
          : "No rush — I didn't add a lane yet. Everything stays private, and you can chat with me here anytime or say friends later.";
      }
      if (question.kind === "skip") {
        return regionOn && !paused
          ? "All good — you're in The Network with no lane turned on yet. Say anytime to turn on friends, dating, or work (both sides say yes first). Until then, chat here (even just your dealbreakers or what you don't want), or add context at https://ntwrk.party/connect."
          : "All good — you're in The Network with no lane turned on yet. Say anytime to turn on friends, dating, or work once intros open here (both sides say yes first). Until then, chat here (even just your dealbreakers or what you don't want), or add context at https://ntwrk.party/connect.";
      }
      return "No rush — I didn't add a lane yet. Stick with chat here or add context anytime at https://ntwrk.party/connect, and jump into friends, dating, or work whenever you're ready.";
    }
    const info = question && publicNetworkAnswer(question.kind);
    if (info) return info;
    if (question?.kind === "membership") return 'You’re a member of The Network. To check your saved details, text "show my profile", or ask "my domains" for your active categories.';
    if (question?.kind === "choice") {
      const age = await this.accountsFor(tx).lowestAge(e164, binding.person);
      const next = canBeMatched(age) ? "Friends is for hangouts and activities, Dating is for romance, and Work is for career and projects." : "Friends is for shared activities.";
      return `${next} Everything happens right here in this thread, and I didn't add any lane — reply with what you want or say skip anytime.`;
    }
    const status = !regionOn
      ? paused ? "You paused introductions. New introductions are also paused here." : "New introductions are paused here."
      : paused ? "You paused introductions. Say “resume matching” to turn them back on."
      : question ? "Introductions are open in your area. That alone doesn’t confirm your eligibility or a match."
      : "This message didn’t start a new search. Tell me who you’d like to meet.";
    if (!question) {
      const optionalSources = rt.app.id === "ntwrk" && this.env.PLATFORM_ENV === "staging"
        && this.env.NETWORK_PROFILE_CONNECTIONS === "private-pilot" && stagingSiteOrigins(this.env).ntwrk;
      const next = optionalSources
        ? "Want help adding interests or free time? Text CONNECT for your assistant, Gmail or Calendar."
        : "Ask “Anything fun?” for public events.";
      return `You’ve already joined The Network. ${status} ${next}`;
    }
    const alert = question.kind === "notification" ? " I can’t promise a match alert." : "";
    return `${status}${alert}${this.notify ? " Text UPDATES to check your inbox." : ""}`;
  }

  // spec/probeDispatch.md, "A threaded reply stays with the invitation it answers"
  private async resolveThreadParent(rt: NetworkRuntime, memberId: MemberId, ev: Extract<ChannelEvent, { kind: "message" }>) {
    const parent = ev.replyToMessageId;
    if (parent === undefined) return undefined;
    if (!parent || !ev.to || ev.isGroup || ev.channel !== "blooio") return null;
    const rows = await rt.scoped(tx => tx<{id: string}[]>`select o.id from platform.outbound o
      where o.app_id=${rt.app.id} and o.member_id=${memberId} and o.line=${normalizeAddress(ev.to!)}
        and o.to_address=${normalizeAddress(ev.from)} and o.status in ('accepted','sent','delivered','read')
        and o.sent_at <= ${new Date(ev.receivedAt)}
        and (o.provider_message_id=${parent} or o.provider_message_ids ? ${parent})
      limit 2`);
    return rows.length === 1 ? rows[0]!.id : null;
  }

  private async memberUnit(rt: NetworkRuntime, memberId: MemberId, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string, kw: ReturnType<typeof platformKeyword>, systemReply?: string, fromAssistant = false, reportReply?: SharedReportChoiceOwner, allowOnboardingReply = false): Promise<InboundOutcome> {
    const keyword = kw === "stop" || kw === "stop_all" ? "STOP" : kw === "start" ? "START" : kw === "help" ? "HELP" : undefined;
    let tagSyncJob: { personId: string; e164: string; addedTagIds: string[]; removedTagIds: string[]; age?: number; explicitCliAdd?: boolean } | undefined;
    let droppedFacts: { personId: string; tags: string[] } | undefined;
    const outcome = await rt.unitOfWork(async n => {
      if ((await rt.scoped(tx => tx`select 1 from network.messages where app_id = ${rt.app.id} and id = ${rowId}`)).length) return "duplicate" as const;
      if (n.isDeclined(memberId)) return "handled" as const;
      const t = this.clock.now();
      const channel = ev.transport === "sms" ? "sms" : "imessage";
      const source = fromAssistant ? "mcp" : "thread";
      const commandText = !keyword && inboundMayCommand(source);
      const surveyAnswer = commandText && interruptionFeedbackAnswer(ev.text);
      const bodyKind = inboundBody(source, !!surveyAnswer);
      const inbound = { id: rowId, member_id: memberId, direction: "inbound", channel,
        body: bodyKind === "InboundBodyAgentProfile" ? "Private profile from the member's agent." : bodyKind === "InboundBodyFeedback" ? "Private invitation feedback." : ev.text, status: "received",
        type: bodyKind === "InboundBodyAgentProfile" ? "agent_profile" : bodyKind === "InboundBodyFeedback" ? "interruption_feedback" : null, opportunity_id: null, proactive: false, system: false, ts: new Date(t) };
      const signedDirect = commandText && this.inboundTurn();
      if (reportReply) {
        if (!signedDirect || reportReply.app !== rt.app.id || reportReply.memberId !== memberId || !rt.signedMemberTurn(memberId, rowId)) return "ignored";
        const person = await this.accounts.personFor(signedDirect.from);
        if (person?.id !== reportReply.personId || await this.accounts.banned(signedDirect.from, person)) return "ignored";
        const membership = await this.people.getMembership(person.id, rt.app.id);
        if (membership?.memberId !== memberId || membership.state !== "active" || membership.review !== null) return "ignored";
      }
      const directNetwork = signedDirect && !reportReply && rt.app.id === "ntwrk" && !ev.mediaUrls?.length;
      const qaCmd = commandText && !ev.mediaUrls?.length ? networkQaCommand(ev.text) : undefined;
      const question = directNetwork && !qaCmd ? memberQuestion(ev.text) : undefined;
      const soloQuestion = question?.kind === "solo";
      const bareChoice = question?.kind === "choice" && "bare" in question && question.bare === true;
      const offerOnly = question?.kind === "skip" || question?.kind === "undecided" || bareChoice;
      const activePrompt = n.member(memberId).awaiting !== undefined;
      const canAnswerBareChoice = !bareChoice || (!!signedDirect && !activePrompt && !!await this.pendingOf(signedDirect.from, "looking_for", "ntwrk"));
      if (directNetwork && !soloQuestion && (!offerOnly || (bareChoice ? canAnswerBareChoice : signedDirect.serviceChoiceAnswered))
        && (question || (/^join\s/i.test(ev.text.trim()) && this.namedApp(ev.text) === "ntwrk"))
        && rt.signedMemberTurn(memberId, rowId)) {
        rt.unit.memberCommand = async tx => {
          const body = await this.membershipReply(tx, rt, memberId, signedDirect.from, ev.text, n.matchingEnabled());
          if (!body) return;
          rt.unit.inbound = inbound;
          const links = body.includes("https://ntwrk.party/connect") ? ["https://ntwrk.party/connect"] : [];
          rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "membership_status", links);
        };
        return "membership_status" as const;
      }
      const skipSender = signedDirect ? signedDirect.from : (!this.inboundTurn() ? normalizePhone(ev.from) : undefined);
      if (commandText && !reportReply && rt.app.id === "ntwrk" && !ev.mediaUrls?.length && !activePrompt
        && skipSender && memberQuestion(ev.text)?.kind === "skip"
        && (signedDirect ? rt.signedMemberTurn(memberId, rowId) : !n.memberList().find(m => m.id === memberId)?.optedOut)) {
        const waitlistOwner = await this.accounts.activeMembership(rt.app, { e164: skipSender, personId: null });
        const waitlistCity = waitlistOwner?.membership.memberId === memberId
          && typeof waitlistOwner.membership.profile.waitlistCity === "string"
          && waitlistOwner.membership.profile.waitlistCity.trim()
          ? waitlistOwner.membership.profile.waitlistCity.trim()
          : undefined;
        if (waitlistCity) {
          const skipBody = `All good — you're on the waitlist for ${waitlistCity}. Chat anytime if you want to add what you're looking for.`;
          if (signedDirect) {
            rt.unit.memberCommand = async tx => {
              const binding = await memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: skipSender });
              if (!binding?.member) return;
              rt.unit.inbound = inbound;
              rt.guardedSystemReply(memberId, `sys:${rowId}`, skipBody, "membership_status");
            };
          } else {
            rt.unit.inbound = inbound;
            rt.guardedSystemReply(memberId, `sys:${rowId}`, skipBody, "membership_status");
          }
          return "membership_status" as const;
        }
      }
      const vouchSender = signedDirect ? signedDirect.from : (!this.inboundTurn() ? normalizePhone(ev.from) : undefined);
      const vouchCmd = commandText && vouchSender && !ev.mediaUrls?.length ? vouchMemberCommand(ev.text) : undefined;
      if (vouchCmd && vouchSender && (signedDirect ? rt.signedMemberTurn(memberId, rowId) : !n.memberList().find(m => m.id === memberId)?.optedOut)) {
        rt.unit.memberCommand = async tx => {
          const accounts = this.accountsFor(tx);
          const binding = await memberCommandOwner(tx, accounts, { app: rt.app, memberId, e164: vouchSender });
          if (!binding?.member) return;
          const now = this.clock.now();
          const activeMode = this.vouching.activeMode();
          let body: string;
          if (!activeMode) {
            body = vouchCmd.kind === "status"
              ? "Vouching is currently turned off (open matching mode). No vouch is needed to be matched right now."
              : "Vouching is currently turned off, so vouches aren’t needed right now.";
          } else if (vouchCmd.kind === "invalid") {
            body = 'To vouch for someone, text "vouch +1..." with their phone number or "vouch VCH-..." with their vouch code. Text "my vouches" to check your balance.';
          } else {
            const age = await accounts.lowestAge(vouchSender, binding.person);
            const minorSignal = await accounts.store.minorSignalOpen(binding.person.id);
            const safetyHeld = await accounts.hasActiveSafetyHoldOrQuarantine(binding.person.id);
            const isAdult = !minorSignal && age !== undefined && canBeMatched(age);
            const [verifyRow] = await tx<{ ok: boolean }[]>`
              select (
                exists (
                  select 1 from network.facets
                  where app_id = ${rt.app.id} and member_id = ${memberId}
                    and status = 'confirmed' and 'verify:age:pass' = any(tags)
                ) and not exists (
                  select 1 from network.facets
                  where app_id = ${rt.app.id} and member_id = ${memberId}
                    and status = 'confirmed' and 'verify:age:fail' = any(tags)
                )
              ) as ok`;
            const verifiedIdentity = verifyRow?.ok === true;
            if (vouchCmd.kind === "status") {
              const status = await this.vouching.getStatusForPerson({
                personId: binding.person.id,
                isAdult,
                verifiedIdentity,
                safetyHold: safetyHeld,
                mode: activeMode,
                at: now,
              }, tx);
              if (!status) return;
              body = formatMyVouchesReply(status, this.vouching.config(activeMode));
            } else {
              const issued = await this.vouching.issueVouch({
                voucherPersonId: binding.person.id,
                voucherE164: vouchSender,
                target: vouchCmd.targetKind === "phone"
                  ? { kind: "phone", e164: vouchCmd.e164 }
                  : { kind: "code", code: vouchCmd.code },
                originAppId: rt.app.id,
                voucherIsAdult: isAdult,
                voucherVerifiedIdentity: verifiedIdentity,
                voucherSafetyHold: safetyHeld,
                mode: activeMode,
                at: now,
              }, tx);
              body = formatIssueVouchReply(issued, this.vouching.config(activeMode).earnedPerCleanMeetup);
            }
          }
          rt.unit.inbound = inbound;
          if (signedDirect) {
            rt.unit.atomicReply = "member_vouch";
            rt.collectedMemberReply(memberId, `sys:${rowId}`, body, "member_vouch");
          } else {
            rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "member_vouch");
          }
        };
        return "member_vouch" as const;
      }
      const relDispute = commandText && signedDirect && !ev.mediaUrls?.length ? reliabilityDisputeCommand(ev.text) : undefined;
      if (relDispute && signedDirect && rt.signedMemberTurn(memberId, rowId)) {
        rt.unit.memberCommand = async tx => {
          const accounts = this.accountsFor(tx);
          const binding = await memberCommandOwner(tx, accounts, { app: rt.app, memberId, e164: signedDirect.from });
          if (!binding?.member) return;
          const saved = await accounts.getMemberReliability(binding.person.id);
          const stored = saved ? {
            noShows: 0,
            completedSinceLastNoShow: saved.cleanStreak,
            strikes: saved.strikes,
            lateCancels4h: saved.lateCancels4h,
            lateCancels24h: saved.lateCancels24h,
            rescheduleChurn: saved.rescheduleChurn,
            resolved90d: saved.resolved90d,
            completed90d: saved.completed90d,
            provisionalNoShow: saved.provisionalNoShow,
            updatedAt: saved.updatedAt,
            lastStrikeAt: saved.updatedAt,
          } : undefined;
          const info = n.reliabilityStatus(memberId, stored) ?? reliabilityRecoveryInfo({
            noShows: 0,
            completedSinceLastNoShow: saved?.cleanStreak ?? 0,
            strikes: saved?.strikes ?? 0,
            provisionalNoShow: saved?.provisionalNoShow ?? false,
            ...(saved?.updatedAt !== undefined ? { updatedAt: saved.updatedAt, lastStrikeAt: saved.updatedAt } : {}),
          }, this.clock.now());
          if (relDispute.kind === "dispute") {
            await this.audit.write({
              at: this.clock.now(),
              actor: memberId,
              roles: [],
              action: "member_reliability_dispute",
              targetType: "member",
              targetId: memberId,
              mode: "real",
              ok: true,
              app: rt.app.id,
              detail: {
                effectiveStrikes: info.effectiveStrikes,
                rawStrikes: info.rawStrikes,
                tier: info.tier,
                daysUntilCoolOffLifts: info.daysUntilCoolOffLifts,
              },
            }).catch(() => {});
          }
          let body: string;
          if (info.effectiveStrikes <= 0 && info.tier === "RelOk") {
            body = "Your reliability standing is clear (0 active strikes). No cool-off or restrictions are active on your account.";
          } else if (relDispute.kind === "dispute") {
            const expiry = info.daysUntilCoolOffLifts !== null
              ? `Your cool-off also lifts automatically in ${info.daysUntilCoolOffLifts} ${info.daysUntilCoolOffLifts === 1 ? "day" : "days"} (1 strike expires every ${RELIABILITY_TIME_DECAY_DAYS} clean days).`
              : info.daysUntilNextDecay !== null
                ? `Your next strike expires automatically in ${info.daysUntilNextDecay} ${info.daysUntilNextDecay === 1 ? "day" : "days"} (1 strike every ${RELIABILITY_TIME_DECAY_DAYS} clean days).`
                : `1 strike expires automatically every ${RELIABILITY_TIME_DECAY_DAYS} clean days.`;
            body = `I’ve logged your mistaken no-show dispute for support review (${info.effectiveStrikes} active ${info.effectiveStrikes === 1 ? "strike" : "strikes"}). ${expiry} You can also text HELP for direct support.`;
          } else {
            body = reliabilityNoticeMessage(info)
              ?? `You currently have ${info.effectiveStrikes} active reliability ${info.effectiveStrikes === 1 ? "strike" : "strikes"}. 1 strike expires automatically every ${RELIABILITY_TIME_DECAY_DAYS} clean days, and every 2 clean attendances also clears a strike.`;
          }
          rt.unit.inbound = inbound;
          rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "reliability_dispute");
        };
        return "handled" as const;
      }
      const careerSearch = commandText && isCareerDomain(rt.app.id) && careerSearchCommand(ev.text);
      if (careerSearch) {
        const reason = "career_candidate_search" as const;
        if (!signedDirect || !rt.signedMemberTurn(memberId, rowId)) return reason;
        rt.unit.memberCommand = async tx => {
          const owner = { app: rt.app, memberId, e164: signedDirect.from };
          const body = await applyCareerSearchCommand(tx, this.accountsFor(tx), owner, careerSearch, ev.receivedAt, this.clock.now());
          if (!body) return;
          rt.unit.inbound = inbound;
          rt.unit.atomicReply = reason;
          rt.collectedMemberReply(memberId, `sys:${rowId}`, body, reason);
        };
        return reason;
      }
      const careerGigSearch = commandText && isCareerDomain(rt.app.id) && careerGigSearchCommand(ev.text);
      if (careerGigSearch) {
        const reason = "career_candidate_search" as const;
        if (!signedDirect || !rt.signedMemberTurn(memberId, rowId)) return reason;
        rt.unit.memberCommand = async tx => {
          const owner = { app: rt.app, memberId, e164: signedDirect.from };
          const body = await applyCareerGigSearchCommand(tx, this.accountsFor(tx), owner, careerGigSearch, ev.receivedAt, this.clock.now());
          if (!body) return;
          rt.unit.inbound = inbound;
          rt.unit.atomicReply = reason;
          rt.collectedMemberReply(memberId, `sys:${rowId}`, body, reason);
        };
        return reason;
      }
      if (commandText && signedDirect) {
        const probeAt = n.openProbeAt(memberId);
        if (probeAt !== undefined) {
          this.fallback.invalidateOnNewerMemberProbe(rt.app.id, memberId, probeAt);
        }
      }
      const parsedFallbackCmd = commandText && signedDirect ? parseFallbackSmsCommand(ev.text) : undefined;
      const hasFallbackSession = parsedFallbackCmd
        ? (this.fallback.hasActiveSession(rt.app.id, memberId)
          || await rt.scoped(tx => this.fallback.hasActiveSessionAsync(tx, rt.app.id, memberId)).catch(() => false))
        : false;
      const fallbackCmd = hasFallbackSession ? parsedFallbackCmd : undefined;
      if (fallbackCmd && signedDirect && rt.signedMemberTurn(memberId, rowId)) {
        rt.unit.memberCommand = async tx => {
          const accounts = this.accountsFor(tx);
          const owner = { app: rt.app, memberId, e164: signedDirect.from };
          const binding = await memberCommandOwner(tx, accounts, owner);
          if (!binding?.member) return;
          const age = await accounts.lowestAge(signedDirect.from, binding.person);
          if (age === undefined) return;
          const reply = await this.fallback.handleSmsCommand(tx, {
            appId: rt.app.id,
            memberId,
            memberAge: age,
            command: fallbackCmd,
          });
          if (!reply) return;
          rt.unit.inbound = inbound;
          rt.collectedMemberReply(memberId, `sys:${rowId}`, reply.body, "external_fallback", reply.publicLinks);
        };
        return "external_fallback" as const;
      }
      const tagSender = signedDirect ? signedDirect.from : (!this.inboundTurn() ? normalizePhone(ev.from) : undefined);
      const tagCmd = commandText && tagSender && !ev.mediaUrls?.length ? parseMemberTagCommand(ev.text) : undefined;
      if (tagCmd && tagSender && (signedDirect ? rt.signedMemberTurn(memberId, rowId) : !n.memberList().find(m => m.id === memberId)?.optedOut)) {
        rt.unit.memberCommand = async tx => {
          const accounts = this.accountsFor(tx);
          const owner = { app: rt.app, memberId, e164: tagSender };
          const binding = await memberCommandOwner(tx, accounts, owner);
          if (!binding?.member) return;
          const age = await accounts.lowestAge(tagSender, binding.person);
          const minor = age === undefined || !canBeMatched(age);
          const lane: TagLaneContext = rt.app.id === "love" ? "Love" : rt.app.id === "career" ? "Hire" : "Friend";
          const nowDate = new Date(this.clock.now());
          const capReply = `You already have ${maxActiveTagsPerMember} saved tags, the most you can keep. Remove one first, e.g. "remove tag <name>".`;
          const saveChatTag = async (node: NonNullable<ReturnType<typeof TAG_BY_ID.get>>, explicit: boolean): Promise<boolean> => {
            await tx`select id from network.members where app_id = ${rt.app.id} and id = ${memberId} for update`;
            const [count] = await tx<{ total: number; present: boolean | null }[]>`select count(distinct tag_id)::int as total, bool_or(tag_id = ${node.id}) as present
              from network.entity_tags
              where app_id = ${rt.app.id} and member_id = ${memberId} and entity_type = 'member'`;
            if (!count?.present && (count?.total ?? 0) >= maxActiveTagsPerMember) return false;
            const provenance = explicit ? "explicit_user" : "inferred_chat";
            await tx`insert into network.entity_tags
                (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
              values (${rt.app.id}, ${memberId}, 'member', ${memberId}, ${node.id}, ${node.facet}, 'has', 'soft', ${privacyScopeForTag(node.id)}, ${provenance}, 1000, ${explicit}, ${nowDate}, ${nowDate})
              on conflict (app_id, entity_type, entity_id, tag_id, polarity) do update set
                confirmed_by_member = network.entity_tags.confirmed_by_member or excluded.confirmed_by_member,
                provenance = case when network.entity_tags.provenance = 'explicit_user' or excluded.provenance = 'explicit_user' then 'explicit_user' else excluded.provenance end,
                confidence_pm = 1000, updated_at = excluded.updated_at`;
            return true;
          };
          let body: string;
          if (tagCmd.kind === "list") {
            const page = tagCmd.page ?? 1;
            const rows = await tx<{ tag_id: string }[]>`select distinct tag_id from network.entity_tags
              where app_id = ${rt.app.id} and member_id = ${memberId} and entity_type = 'member' and privacy_scope <> 'agent_private'
                and (polarity <> 'avoids' or tag_id = any(${tx.array([...SELF_AVOIDANCE_DISPLAY_TAGS], "TEXT")}))
              order by tag_id limit ${maxActiveTagsPerMember + 1} offset ${(page - 1) * maxActiveTagsPerMember}`;
            const shown = rows.slice(0, maxActiveTagsPerMember);
            body = shown.length
              ? `Your tags: ${shown.map(r => TAG_BY_ID.get(r.tag_id)?.label ?? r.tag_id).join(", ")}.${rows.length > maxActiveTagsPerMember ? ` Reply "my tags ${page + 1}" to see the rest.` : ""} Reply naturally (e.g. "stopped climbing, into running") or "add tag <name>" / "remove tag <name>".`
              : page > 1
                ? 'No more saved tags to show. Reply "my tags" to see them from the start.'
                : 'You have no saved tags yet. Tell me what you are into or reply "add tag <name>".';
          } else if (tagCmd.kind === "cli") {
            const resolved = canonicalizeTagInput(tagCmd.phrase);
            const node = resolved ? TAG_BY_ID.get(resolved.tagId) : undefined;
            if (!node) {
              body = `I didn't recognize the tag "${tagCmd.phrase.slice(0, 40)}".`;
            } else if (tagCmd.action === "remove") {
              await tx`delete from network.entity_tags
                where app_id = ${rt.app.id} and member_id = ${memberId} and entity_type = 'member' and tag_id = ${node.id}`;
              await rt.clearMemberTagProjections(tx, memberId, node.id);
              tagSyncJob = { personId: binding.person.id, e164: tagSender, addedTagIds: [], removedTagIds: [node.id], age };
              body = `Removed tag: ${node.label}.`;
            } else if (!isTagAllowedInContext(node.id, lane, "soft", "explicit_user", minor, false)) {
              body = minor
                ? "That tag isn't available for teen accounts."
                : "That tag isn't available in this lane.";
            } else {
              const saved = await saveChatTag(node, true);
              if (saved) {
                tagSyncJob = { personId: binding.person.id, e164: tagSender, addedTagIds: [node.id], removedTagIds: [], age, explicitCliAdd: true };
              }
              body = saved ? `Added tag: ${node.label}.` : capReply;
            }
          } else {
            const removedLabels: string[] = [];
            const addedLabels: string[] = [];
            const removedIds: string[] = [];
            let blockedMsg: string | undefined;
            for (const phrase of tagCmd.remove) {
              const resolved = canonicalizeTagInput(phrase);
              const node = resolved ? TAG_BY_ID.get(resolved.tagId) : undefined;
              if (!node) continue;
              await tx`delete from network.entity_tags
                where app_id = ${rt.app.id} and member_id = ${memberId} and entity_type = 'member' and tag_id = ${node.id}`;
              await rt.clearMemberTagProjections(tx, memberId, node.id);
              removedLabels.push(node.label);
              removedIds.push(node.id);
            }
            for (const phrase of tagCmd.add) {
              const resolved = canonicalizeTagInput(phrase);
              const node = resolved ? TAG_BY_ID.get(resolved.tagId) : undefined;
              if (!node) continue;
              if (!isTagAllowedInContext(node.id, lane, "soft", "explicit_user", minor, false)) {
                blockedMsg = minor
                  ? "That tag isn't available for teen accounts."
                  : "That tag isn't available in this lane.";
                continue;
              }
              if (await saveChatTag(node, false)) {
                addedLabels.push(node.label);
              }
              else blockedMsg = capReply;
            }
            if (removedIds.length) {
              tagSyncJob = { personId: binding.person.id, e164: tagSender, addedTagIds: [], removedTagIds: removedIds, age };
            }
            const parts: string[] = [];
            if (removedLabels.length) parts.push(`removed ${removedLabels.join(", ")}`);
            if (addedLabels.length) parts.push(`added ${addedLabels.join(", ")}`);
            body = parts.length
              ? `Updated your tags: ${parts.join("; ")}.${blockedMsg ? ` ${blockedMsg}` : ""}`
              : blockedMsg ?? "I didn't find a tag to update.";
          }
          rt.unit.inbound = inbound;
          if (signedDirect) {
            rt.collectedMemberReply(memberId, `sys:${rowId}`, body, "member_tags");
          } else {
            rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "member_tags");
          }
        };
        return "member_tags" as const;
      }
      const boundaryCheck = commandText && signedDirect
        ? checkChildcareOrRideshareBoundary(ev.text, isCity(rt.city) ? rt.city : "nyc")
        : { blocked: false as const };
      if (boundaryCheck.blocked && signedDirect && rt.signedMemberTurn(memberId, rowId)) {
        rt.unit.memberCommand = async tx => {
          const binding = await memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: signedDirect.from });
          if (!binding?.member) return;
          rt.unit.inbound = inbound;
          rt.collectedMemberReply(memberId, `sys:${rowId}`, boundaryCheck.message, "exchange", [boundaryCheck.directoryUrl]);
        };
        return "exchange" as const;
      }
      const gatheringRsvp = commandText && gatheringRsvpCommand(ev.text);
      const gatheringFollowup = commandText && gatheringFollowupCommand(ev.text);
      if (gatheringRsvp || (commandText && gatheringFollowupRequested(ev.text))) {
        const reason = gatheringRsvp ? "gathering_rsvp" : "gathering_followup";
        if ((!gatheringRsvp && !gatheringFollowup) || !signedDirect || !rt.signedMemberTurn(memberId, rowId)) return reason;
        rt.unit.memberCommand = async tx => {
          const owner = { app: rt.app, memberId, e164: signedDirect.from };
          const accounts = this.accountsFor(tx);
          const turn = { id: rowId, at: ev.receivedAt };
          const now = this.clock.now();
          const body = gatheringRsvp ? await saveGatheringRsvp(tx, accounts, owner, gatheringRsvp, turn, now)
            : gatheringFollowup && await saveGatheringFollowup(tx, accounts, owner, gatheringFollowup, turn, now, this.hashKey);
          if (!body) return;
          rt.unit.inbound = inbound;
          rt.unit.atomicReply = reason;
          rt.collectedMemberReply(memberId, `sys:${rowId}`, body, reason);
        };
        return reason;
      }
      const calendar = commandText && calendarInviteRequest(ev.text);
      if (calendar) {
        if (!signedDirect || !rt.signedMemberTurn(memberId, rowId)) return "calendar_invite";
        rt.unit.memberCommand = async tx => {
          const owner = { app: rt.app, memberId, e164: signedDirect.from };
          const origin = this.siteOrigin(rt.app);
          const reply = await issueCalendarInvite(tx, this.accountsFor(tx), owner, rt.pg.id, calendar, origin, this.clock.now());
          if (!reply) return;
          rt.unit.inbound = inbound;
          rt.unit.atomicReply = "calendar_invite";
          rt.collectedMemberReply(memberId, `sys:${rowId}`, reply.body, "calendar_invite", reply.link ? [reply.link] : []);
        };
        return "calendar_invite";
      }
      const controls = commandText && participationCommand(ev.text);
      if (controls) {
        if (!signedDirect || !rt.signedMemberTurn(memberId, rowId)) return "participation_controls";
        rt.unit.memberCommand = async tx => {
          const owner = { app: rt.app, memberId, e164: signedDirect.from };
          const body = await saveParticipationControl(tx, this.accountsFor(tx), owner, controls, rt.wiring.prefs(ADULT_AGE).categoriesOptIn, this.clock.now());
          if (body === undefined) return;
          rt.unit.inbound = inbound;
          rt.unit.atomicReply = "participation_controls";
          rt.collectedMemberReply(memberId, `sys:${rowId}`, body, "participation_controls");
        };
        return "participation_controls";
      }
      const factCommand = commandText && memberFactCommand(ev.text);
      if (factCommand) {
        if (!signedDirect || !rt.signedMemberTurn(memberId, rowId)) return "profile_fact_edit";
        rt.unit.memberCommand = async tx => {
          const owner = { app: rt.app, memberId, e164: signedDirect.from };
          const binding = await memberCommandOwner(tx, this.accountsFor(tx), owner);
          if (!profileFactEditMayRead(true, !!binding?.member, signedDirect.app === rt.app.id) || !binding?.member) return;
          const reply = await this.replyToProfileFactEdit(tx, rt, memberId, rowId, factCommand);
          if (reply.droppedTags?.length) droppedFacts = { personId: binding.person.id, tags: reply.droppedTags };
          rt.unit.inbound = inbound;
          rt.unit.atomicReply = "profile_fact_edit";
          rt.collectedMemberReply(memberId, reply.id, reply.body, "profile_fact_edit");
        };
        return "profile_fact_edit";
      }
      const inviteDelivery = commandText && memberInviteDeliveryCommand(ev.text);
      if (inviteDelivery) {
        if (!signedDirect || !rt.signedMemberTurn(memberId, rowId)) return "handled";
        rt.unit.inbound = inbound;
        rt.unit.privateInviteTurn = true;
        rt.unit.memberCommand = tx => this.replyToExpectedInvitation(tx, rt, memberId, signedDirect.from, rowId, inviteDelivery);
        return "member_invitation_delivery";
      }
      const homeHelpConsent = signedDirect && boundedHomeHelpConsentCommand(ev.text);
      if (homeHelpConsent && rt.signedMemberTurn(memberId, rowId)) {
        rt.unit.inbound = inbound;
        rt.unit.privateHomeHelpTurn = true;
        rt.unit.memberCommand = tx => this.replyToHomeHelpConsent(tx, rt, { memberId, e164: signedDirect.from }, rowId, ev.receivedAt, homeHelpConsent);
        return "bounded_home_help";
      }
      const homeHelp = signedDirect && boundedHomeHelpCommand(ev.text);
      if (homeHelp && rt.signedMemberTurn(memberId, rowId)) {
        rt.unit.inbound = inbound;
        rt.unit.privateHomeHelpTurn = true;
        rt.unit.memberCommand = tx => this.replyToHomeHelp(tx, rt, memberId, signedDirect.from, rowId, homeHelp);
        return "bounded_home_help";
      }
      const inviteReview = signedDirect && inviteReviewCommand(ev.text);
      if (inviteReview && rt.signedMemberTurn(memberId, rowId)) {
        rt.unit.inbound = inbound;
        rt.unit.privateInviteTurn = true;
        rt.unit.memberCommand = tx => this.replyToInvitationReview(tx, rt, memberId, signedDirect.from, rowId, inviteReview);
        return "handled";
      }
      const travel = signedDirect ? travelPresenceCommand(ev.text, this.clock.now()) : undefined;
      const travelCancel = signedDirect ? travelCancellationCommand(ev.text) : undefined;
      const soloEvents = signedDirect ? soloConciergeRequest(ev.text) : undefined;
      if (travel || travelCancel || soloEvents) {
        const reason = travel || travelCancel ? "travel_presence" : "solo_events";
        const e164 = normalizePhone(ev.from);
        if (e164) rt.unit.memberCommand = async tx => {
          const owner = { app: rt.app, memberId, e164 };
          const accounts = this.accountsFor(tx);
          const now = this.clock.now();
          if (travel) {
            const body = await saveTravelPresence(tx, accounts, owner, travel, now);
            if (body === undefined) return;
            rt.unit.inbound = inbound;
            rt.unit.atomicReply = "travel_presence";
            rt.collectedMemberReply(memberId, `sys:${rowId}`, body, "travel_presence");
          } else if (travelCancel) {
            const body = await cancelTravelPresence(tx, accounts, owner, travelCancel.city, now);
            if (body === undefined) return;
            rt.unit.inbound = inbound;
            rt.unit.atomicReply = "travel_presence";
            rt.collectedMemberReply(memberId, `sys:${rowId}`, body, "travel_presence");
          } else if (soloEvents) {
            const useFallback = this.env.NETWORK_EXTERNAL_FALLBACK === "1" || this.env.NETWORK_EXTERNAL_FALLBACK === "true"
              ? this.fallback
              : undefined;
            const reply = await soloConciergeReply(tx, accounts, owner, soloEvents, now, ev.receivedAt, useFallback, {
              statedArea: n.member(memberId).learned.area,
              excludeMessageId: `sys:${rowId}`,
            });
            if (!reply) return;
            rt.unit.inbound = inbound;
            rt.collectedMemberReply(memberId, `sys:${rowId}`, reply.body, "solo_events", reply.publicLinks);
          }
        };
        return reason;
      }
      if (commandText && signedDirect && rt.app.id === "ntwrk" && standingIntentCommand(ev.text)?.kind !== "ListIntents" && rt.signedMemberTurn(memberId, rowId)) {
        const previewCity: City = isCity(rt.city) ? rt.city : "nyc";
        const previewEx = parseExchangeCommand(ev.text, { age: ADULT_AGE, source: "thread", defaultCity: previewCity });
        if (previewEx.kind !== "none" && await this.localExchangeEnabled(signedDirect.from)) {
          rt.unit.memberCommand = async tx => {
            const accounts = this.accountsFor(tx);
            const binding = await memberCommandOwner(tx, accounts, { app: rt.app, memberId, e164: signedDirect.from });
            if (!binding?.member) return;
            const age = await accounts.lowestAge(signedDirect.from, binding.person);
            const safetyProblem = await exchangeMemberSafetyProblem(tx, binding.person?.id ?? null);
            const minorSignal = (binding.person ? await accounts.store.minorSignalOpen(binding.person.id) : true) || safetyProblem === "minor_signal";
            const safetyHeld = (binding.person ? await accounts.hasActiveSafetyHoldOrQuarantine(binding.person.id) : true) || safetyProblem === "safety_held" || safetyProblem === "quarantined";
            const effectiveAge = minorSignal ? 0 : (age ?? 0);
            const memberCity: City = isCity(binding.member.home_city) ? binding.member.home_city : previewCity;
            const parsedEx = parseExchangeCommand(ev.text, { age: effectiveAge, source: "thread", defaultCity: memberCity });
            if (parsedEx.kind === "none") return;
            const now = this.clock.now();
            if (parsedEx.kind === "refused") {
              const links = parsedEx.boundary && parsedEx.boundary.blocked ? [parsedEx.boundary.directoryUrl] : [];
              rt.unit.inbound = inbound;
              rt.collectedMemberReply(memberId, `sys:${rowId}`, parsedEx.message, "exchange", links);
              return;
            }
            if (safetyHeld) {
              rt.unit.inbound = inbound;
              rt.collectedMemberReply(memberId, `sys:${rowId}`, "Local exchange is currently unavailable for your account.", "exchange", []);
              return;
            }
            const cmd = parsedEx.command;
            let body = "";
            const publicLinks: string[] = [];
            if (cmd.kind === "list_mine") {
              const items = await listMemberExchangeItems(tx, memberId, false);
              if (!items.length) {
                body = "You have no active local exchange listings.";
              } else {
                const lines = items.slice(0, 10).map((item, idx) => {
                  publicLinks.push(item.ref);
                  return `${idx + 1}. ${item.ref} (${item.status}) — ${item.title}`;
                });
                body = `Your local exchange listings:\n${lines.join("\n")}\nReply "pause 1", "close <title> listing", or "keep <REF>".`;
              }
            } else if (cmd.kind === "pause" || cmd.kind === "resume" || cmd.kind === "close" || cmd.kind === "keep") {
              let targetRef = cmd.ref;
              if (!targetRef) {
                const items = await listMemberExchangeItems(tx, memberId, false);
                const resolved = resolveMemberExchangeTarget(items.slice(0, 10), cmd);
                if (!resolved.ok) {
                  if (resolved.reason === "ambiguous" && resolved.matches?.length) {
                    const opts = resolved.matches.slice(0, 4).map(m => {
                      publicLinks.push(m.ref);
                      return `${m.ref} (${m.title})`;
                    });
                    body = `Multiple listings match — reply with the ref: ${opts.join(", ")}.`;
                  } else {
                    body = items.length
                      ? 'I couldn\'t match that listing. Reply "my listings" to see your numbered refs.'
                      : "You have no active local exchange listings.";
                  }
                } else {
                  targetRef = resolved.item.ref;
                }
              }
              if (targetRef) {
                const qualityBand = await resolveMemberQualityBand(tx, memberId);
                if (cmd.kind === "keep") {
                  const res = await renewExchangeItem(tx, targetRef, memberId, now, qualityBand);
                  if (res.ok) {
                    publicLinks.push(res.item.ref);
                    body = `Renewed ${res.item.ref} (${res.item.title}).`;
                  } else {
                    body = `I couldn't renew that listing (${res.reason}).`;
                  }
                } else {
                  const nextStatus = cmd.kind === "pause" ? "paused" : cmd.kind === "resume" ? "active" : "closed";
                  const res = await updateExchangeItemStatus(tx, targetRef, memberId, nextStatus, now, qualityBand);
                  if (res.ok) {
                    publicLinks.push(res.item.ref);
                    body = `Updated ${res.item.ref} (${res.item.title}) to ${res.item.status}.`;
                  } else {
                    body = `I couldn't update that listing (${res.reason}).`;
                  }
                }
              }
            } else if ((cmd as { kind: string }).kind === "publish" || (cmd as { kind: string }).kind === "confirm") {
              const publishCmd = cmd as { kind: "publish" | "confirm"; ref?: string; index?: number; query?: string };
              let targetRef = publishCmd.ref;
              if (!targetRef) {
                const items = await listMemberExchangeItems(tx, memberId, false);
                const drafts = items.filter(i => i.status === "draft");
                if (publishCmd.index !== undefined || publishCmd.query) {
                  const resolved = resolveMemberExchangeTarget(
                    publishCmd.index !== undefined ? items.slice(0, 10) : drafts.slice(0, 10),
                    {
                      index: publishCmd.index,
                      query: publishCmd.query,
                    },
                  );
                  if (!resolved.ok) {
                    if (resolved.reason === "ambiguous" && resolved.matches?.length) {
                      const opts = resolved.matches.slice(0, 4).map(m => {
                        publicLinks.push(m.ref);
                        return `${m.ref} (${m.title})`;
                      });
                      body = `Multiple drafts match — reply "publish <REF>" with one of: ${opts.join(", ")}.`;
                    } else {
                      body = drafts.length
                        ? 'I couldn\'t match that draft. Reply "my listings" to see your numbered draft refs.'
                        : "You have no draft local exchange listings ready to publish.";
                    }
                  } else {
                    targetRef = resolved.item.ref;
                  }
                } else if (drafts.length === 1) {
                  targetRef = drafts[0]?.ref;
                } else if (drafts.length > 1) {
                  const opts = drafts.slice(0, 4).map(m => {
                    publicLinks.push(m.ref);
                    return `${m.ref} (${m.title})`;
                  });
                  body = `You have multiple drafts — reply "publish <REF>" with one of: ${opts.join(", ")}.`;
                } else {
                  body = "You have no draft local exchange listings ready to publish.";
                }
              }
              if (targetRef) {
                const qualityBand = await resolveMemberQualityBand(tx, memberId);
                const pub = await publishExchangeDraft(tx, targetRef, memberId, effectiveAge, now, qualityBand);
                if (pub.ok) {
                  publicLinks.push(pub.item.ref);
                  const wakeups = await findIsoWakeupCandidates(tx, pub.item, now).catch(() => []);
                  const enqueued = await enqueueIsoWakeupRechecks(tx, wakeups, now).catch(() => ({
                    queuedCount: 0,
                    queuedRequestIds: [] as readonly string[],
                  }));
                  body = wakeups.length > 0
                    ? `Published ${pub.item.ref}: ${pub.item.title}. Queued ${enqueued.queuedCount || wakeups.length} matching local request(s) for review — I'll check with you before any intro.`
                    : `Published ${pub.item.ref}: ${pub.item.title}. I'll check with you before any introduction.`;
                } else {
                  body = `I couldn't publish that draft (${pub.reason}).`;
                }
              }
            } else if (cmd.kind === "create") {
              const qualityBand = await resolveMemberQualityBand(tx, memberId);
              const created = await createExchangeItem(tx, {
                memberId,
                memberAge: effectiveAge,
                qualityBand,
                draft: cmd.draft,
                status: "active",
                now,
              });
              if (created.ok) {
                publicLinks.push(created.item.ref);
                const wakeups = await findIsoWakeupCandidates(tx, created.item, now).catch(() => []);
                const enqueued = await enqueueIsoWakeupRechecks(tx, wakeups, now).catch(() => ({
                  queuedCount: 0,
                  queuedRequestIds: [] as readonly string[],
                }));
                body = wakeups.length > 0
                  ? `Posted ${created.item.ref}: ${created.item.title}. Queued ${enqueued.queuedCount || wakeups.length} matching local request(s) for review — I'll check with you before any intro.`
                  : `Posted ${created.item.ref}: ${created.item.title}. I'll check with you before any introduction.`;
              } else {
                body = `I couldn't post that listing (${created.reason}).`;
              }
            }
            if (!body) return;
            rt.unit.inbound = inbound;
            rt.collectedMemberReply(memberId, `sys:${rowId}`, body, "exchange", publicLinks);
          };
          return "exchange" as const;
        }
      }
      rt.unit.inbound = inbound;
      rt.replyingTo = memberId;
      let disposition: "handled" | "open";
      const manageIntent = commandText ? standingIntentCommand(ev.text) : undefined;
      if (manageIntent) {
        let standing: ReturnType<typeof n.manageStandingIntents> = { kind: "silent" };
        try {
          const e164 = normalizePhone(ev.from);
          const own = e164 && await this.accounts.activeMembership(rt.app, { e164, personId: null });
          standing = n.manageStandingIntents(memberId, manageIntent, !!own && own.membership.memberId === memberId, rowId);
          if (standing.kind === "reply") {
            rt.system(memberId, `sys:${rowId}`, standing.body, "reply", "standing_intent");
            const references = standing.body.split(/\s+/).filter(token => /^\W*INT-[A-P]{12}\W*$/u.test(token));
            if (references.length) (rt.unit.collectedPublicLinks ??= new Map()).set(`sys:${rowId}`, references);
          }
        } finally {
          if (standing.kind !== "pass") rt.replyingTo = undefined;
        }
        if (standing.kind !== "pass") return "standing_intents" as const;
      }
      const googleCmd = commandText && !ev.mediaUrls?.length ? googleConnectionCommand(ev.text) : undefined;
      if (googleCmd) {
        const e164 = normalizePhone(ev.from);
        const person = e164 && (await this.accounts.personFor(e164));
        const own = person && (await this.accounts.activeMembership(rt.app, { e164: e164!, personId: person.id }));
        if (e164 && own && own.membership.memberId === memberId && !n.memberList().find(m => m.id === memberId)?.optedOut) {
          const sources = await this.connectedSources.listSources(own.person.id).catch(() => []);
          const google = sources.find(s => s.provider === "google");
          const connected = google?.status === "connected";
          const connectUrl = `${this.siteOrigin(rt.app)}/connect`;
          let syncedBit = "";
          if (connected && google?.lastSyncedAt) {
            const mins = Math.max(0, Math.round((t - google.lastSyncedAt) / 60_000));
            syncedBit = mins < 2 ? " (synced just now)"
              : mins < 60 ? ` (last synced ${mins}m ago)`
                : mins < 24 * 60 ? ` (last synced ${Math.round(mins / 60)}h ago)`
                  : ` (last synced ${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: tzForCity(rt.city) }).format(new Date(google.lastSyncedAt))})`;
          }
          const body = googleCmd === "disconnect"
            ? connected
              ? `You can disconnect Google in one tap here: ${connectUrl}`
              : `Your Google account isn't connected right now. If you ever want to link it later: ${connectUrl}`
            : googleCmd === "connect"
              ? connected
                ? `Your Google account (Gmail & Calendar) is already connected${syncedBit}. Manage or re-sync it anytime: ${connectUrl}`
                : `Connect Gmail & Calendar in one tap here so I learn what you're into automatically: ${connectUrl}`
              : connected
                ? `Yes — your Google account (Gmail & Calendar) is connected to The Network${syncedBit}. Manage or disconnect anytime: ${connectUrl}`
                : `Your Google account isn't connected yet. Connect Gmail & Calendar in one tap here: ${connectUrl}`;
          rt.unit.inbound = inbound;
          (rt.unit.collectedPublicLinks ??= new Map()).set(`sys:${rowId}`, [connectUrl]);
          rt.system(memberId, `sys:${rowId}`, body, "reply", "info");
          rt.replyingTo = undefined;
          return "handled" as const;
        }
      }
      if (qaCmd) {
        const e164 = normalizePhone(ev.from);
        const person = e164 && (await this.accounts.personFor(e164));
        const own = person && (await this.accounts.activeMembership(rt.app, { e164: e164!, personId: person.id }));
        const currentMember = n.memberList().find(m => m.id === memberId);
        const safetyProblem = own
          ? await exchangeMemberSafetyProblem(this.sql, own.person.id)
          : "safety_held";
        const safetyHeld = safetyProblem === "safety_held" || safetyProblem === "quarantined";
        if (e164 && own && own.membership.memberId === memberId && !currentMember?.optedOut && !safetyHeld) {
          const age = await this.accounts.lowestAge(e164, own.person);
          const minorSignal = safetyProblem === "minor_signal" || await this.people.minorSignalOpen(own.person.id);
          const adult = !minorSignal && canBeMatched(age);
          const minorNeedsNotice = !adult && currentMember?.minorScopeToldAt === undefined;
          if (!minorNeedsNotice) {
            const connectUrl = "https://ntwrk.party/connect";
            const shareUrl = "https://ntwrk.party";
            const ownHomeCity = homeCityOf(own.membership.profile.homeCity);
            const waitlistCity = !ownHomeCity && typeof own.membership.profile.waitlistCity === "string" && own.membership.profile.waitlistCity.trim()
              ? own.membership.profile.waitlistCity.trim()
              : undefined;
            const homeCity = ownHomeCity ?? rt.city;
            const regionOn = !waitlistCity && (
              (rt.matchingAllowed && n.matchingEnabled())
              || (rt.app.id === "ntwrk" && this.anyLaneMatchingLive(homeCity))
            );
            let body: string;
            const publicLinks: string[] = [];
            if (qaCmd.kind === "stats") {
              const targetCity = qaCmd.city ?? homeCity;
              const cityLabel = QA_CITY_LABEL[targetCity] ?? targetCity;
              const { total, inCity } = await this.eligibleActiveMemberCounts(targetCity);
              const totalText = total <= 1
                ? "you're one of the first active members here"
                : `${total} active members overall`;
              const cityBit = !qaCmd.city && waitlistCity
                ? `, and we're tracking waitlist interest for ${waitlistCity}`
                : inCity >= 2
                  ? `, including ${inCity} in ${cityLabel}`
                  : total > 1
                    ? `, and we're still building density in ${cityLabel}`
                    : "";
              if (adult) {
                body = `The Network is live and growing — ${totalText}${cityBit}. Profiles stay private and both sides say yes first. Bring trusted friends in by texting "vouch" with their number, or share ${shareUrl}.`;
                publicLinks.push(shareUrl);
              } else {
                body = `The Network is live and growing — ${totalText}. Profiles stay private.`;
              }
            } else if (qaCmd.kind === "how_it_works") {
              if (!adult) {
                body = "You can chat with me naturally about what you're into or local all-ages ideas. Everything stays private, and you can ask to see your profile or pause anytime.";
              } else if (waitlistCity) {
                body = `You're on the waitlist for ${waitlistCity} — I'm quietly tracking demand there and will ping you once ${waitlistCity} opens (no random check-ins, and intros only happen when both people say yes). Chat anytime about what you're into or your dealbreakers, or add context at ${connectUrl}.`;
                publicLinks.push(connectUrl);
              } else if (regionOn) {
                body = `Just text me naturally about who you want to meet or what you're into — I stay quiet between matches and only reach out when I spot a good intro (both people say yes first). Optional: add an AI prompt or Google at ${connectUrl} for sharper matches. Anytime, ask to see your profile, vouch a friend, or pause.`;
                publicLinks.push(connectUrl);
              } else {
                body = `Text me naturally about what you're into or your dealbreakers — live introductions are paused while we build the pool in your area, so I'll stay quiet and ping you once matching opens and I spot someone worth meeting (both people say yes first). Optional: add context at ${connectUrl}.`;
                publicLinks.push(connectUrl);
              }
            } else {
              if (!adult) {
                body = "Personal invite links and vouching are for adults 18+. Friends can still check out The Network on their own.";
              } else if (this.vouching.activeMode() === "soft_priority_vouch") {
                body = `Easy — just send them ${shareUrl} (or have them text this number), no invite code needed. Want to vouch them for priority matching? Text "vouch +1..." with their number (or "my vouches" to check your balance).`;
                publicLinks.push(shareUrl);
              } else if (this.vouching.activeMode()) {
                body = `Easy — text "vouch +1..." with their number (or "my vouches" to check your balance), share ${shareUrl}, or say "Invite my friend <Name>" for a personal invite link.`;
                publicLinks.push(shareUrl);
              } else {
                body = `Easy — share ${shareUrl} so they can join directly, or say "Invite my friend <Name>" for a personal invite link. When vouching is on, you can also text "vouch +1..."`;
                publicLinks.push(shareUrl);
              }
            }
            rt.unit.inbound = inbound;
            rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "info", publicLinks);
            rt.replyingTo = undefined;
            return "handled" as const;
          }
        }
      }
      if (commandText && !ev.mediaUrls?.length && this.vouching.activeMode() === "soft_priority_vouch") {
        const simpleInvite = n.consumeSimpleInviteTurn(memberId, ev.text);
        if (simpleInvite.matched) {
          const e164 = normalizePhone(ev.from);
          const person = e164 && (await this.accounts.personFor(e164));
          const own = person && (await this.accounts.activeMembership(rt.app, { e164: e164!, personId: person.id }));
          const currentMember = n.memberList().find(m => m.id === memberId);
          const safetyProblem = own
            ? await exchangeMemberSafetyProblem(this.sql, own.person.id)
            : "safety_held";
          const safetyHeld = safetyProblem === "safety_held" || safetyProblem === "quarantined";
          if (e164 && own && own.membership.memberId === memberId && !currentMember?.optedOut && !safetyHeld) {
            const age = await this.accounts.lowestAge(e164, own.person);
            const minorSignal = safetyProblem === "minor_signal" || await this.people.minorSignalOpen(own.person.id);
            const adult = !minorSignal && canBeMatched(age);
            const minorNeedsNotice = !adult && currentMember?.minorScopeToldAt === undefined;
            if (!minorNeedsNotice) {
              const shareUrl = `https://${rt.app.domain}`;
              const body = !adult
                ? "Personal invites and vouching are for adults 18+. Friends can still check out The Network on their own."
                : simpleInvite.friendName
                  ? `Easy — just send ${simpleInvite.friendName} ${shareUrl} (or have them text this number), no invite code needed. Want to give them priority matching? Text "vouch" + their number anytime.`
                  : `No invite code or confirmation needed — just send your friend ${shareUrl} (or have them text this number). To vouch someone for priority matching, text "vouch" + their number anytime.`;
              rt.unit.inbound = inbound;
              rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "info", adult ? [shareUrl] : []);
              rt.replyingTo = undefined;
              return "handled" as const;
            }
          }
        }
      }
      const dealbreakers = commandText && !ev.mediaUrls?.length ? extractMemberDealbreakers(ev.text) : [];
      if (dealbreakers.length > 0) {
        const e164 = normalizePhone(ev.from);
        const person = e164 && (await this.accounts.personFor(e164));
        const own = person && (await this.accounts.activeMembership(rt.app, { e164: e164!, personId: person.id }));
        const currentMember = n.memberList().find(m => m.id === memberId);
        const safetyHeld = own
          ? (await exchangeMemberSafetyProblem(this.sql, own.person.id)) !== undefined
            || (await this.people.minorSignalOpen(own.person.id))
          : true;
        if (e164 && own && own.membership.memberId === memberId && !currentMember?.optedOut && !safetyHeld) {
          const age = await this.accounts.lowestAge(e164, own.person);
          if (canBeMatched(age)) {
            rt.unit.inbound = inbound;
            rt.unit.memberCommand = async tx => {
              const accounts = this.accountsFor(tx);
              const binding = await memberCommandOwner(tx, accounts, { app: rt.app, memberId, e164 });
              if (!binding?.member) return;
              const txAge = await accounts.lowestAge(e164, binding.person);
              const safetyProblem = await exchangeMemberSafetyProblem(tx, binding.person.id);
              const txBlocked = !canBeMatched(txAge)
                || safetyProblem !== undefined
                || (await accounts.store.minorSignalOpen(binding.person.id));
              if (txBlocked) return;
              const rows = await tx<{ app_id: string; profile: Record<string, unknown> | null }[]>`
                select app_id, profile
                from platform.memberships
                where person_id = ${binding.person.id}::uuid and state = 'active' and review is null
                order by app_id
                for update
              `;
              const ownRow = rows.find(r => r.app_id === rt.app.id);
              if (!ownRow) return;
              const ownProfile = (ownRow.profile && typeof ownRow.profile === "object" && !Array.isArray(ownRow.profile)) ? ownRow.profile : {};
              const existingRaw = Array.isArray(ownProfile.dealbreakers)
                ? ownProfile.dealbreakers.filter((v): v is string => typeof v === "string")
                : [];
              const seen = new Set(existingRaw.map(v => v.toLowerCase()));
              const merged = [...existingRaw];
              const newlyAdded: string[] = [];
              for (const item of dealbreakers) {
                const key = item.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                merged.push(item);
                newlyAdded.push(item);
              }
              const finalList = merged.slice(-12);
              for (const row of rows) {
                const base = (row.profile && typeof row.profile === "object" && !Array.isArray(row.profile)) ? row.profile : {};
                const nextProfile = { ...base, dealbreakers: finalList };
                await tx`update platform.memberships set profile = ${nextProfile}::jsonb where app_id = ${row.app_id} and person_id = ${binding.person.id}::uuid and state = 'active' and review is null`;
              }
              for (const item of newlyAdded) {
                await tx`insert into network.facets (app_id, id, member_id, kind, value, privacy_scope, provenance, source, tags)
                  values (${rt.app.id}, ${`db_${randomUUID()}`}, ${memberId}, 'boundary', ${item}, 'matchable', 'said', 'chat', array['dealbreaker'])`;
              }
              const shown = dealbreakers.slice(0, 4).join(", ") + (dealbreakers.length > 4 ? ` (+${dealbreakers.length - 4} more)` : "");
              const body = `Noted — saved your dealbreakers (${shown}). I'll filter those out before suggesting anyone. Anything else you want or definitely don't want?`;
              rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "info");
            };
            rt.replyingTo = undefined;
            return "handled" as const;
          }
        }
      }
      const read = commandText ? profileReadRequest(ev.text, this.apps) : undefined;
      if (read) {
        try {
          const e164 = normalizePhone(ev.from);
          const person = e164 && (await this.accounts.personFor(e164));
          const own = person && (await this.accounts.activeMembership(rt.app, { e164: e164!, personId: person.id }));
          // Recheck canonical phone/person/age/review/consent authority inside the
          // ordinary member unit. This is a reply, never a compliance exemption.
          const sameMember = !!own && own.membership.memberId === memberId;
          const optedOut = sameMember && !!n.memberList().find((m) => m.id === memberId)?.optedOut;
          const result = stepProfileRead(read.decision, {
            type: "resolveRead",
            sameMember,
            optedOut,
            requestedAppMatches: read.app === rt.app.id,
          });
          let body: string;
          switch (result.phase) {
            case "AskWhichApp":
              body = "Which profile should I show? For example, say: show my Friends profile.";
              break;
            case "RefuseOtherProfile":
              body = "I can only show the profile saved for your own number.";
              break;
            case "DifferentAppLine":
              body = `This line is for ${rt.app.name}. Ask for that profile here.`;
              break;
            case "ShowOwnProfile": {
              if (!e164 || !own) return "handled" as const;
              const [age, domainRows, connectedSourceRows, profileDetails] = await Promise.all([
                this.accounts.lowestAge(e164, own.person),
                this.people.listMemberDomains(own.person.id).catch(() => []),
                this.connectedSources.listSources(own.person.id).catch(() => []),
                rt.scoped(async tx => {
                  const [tagRows, facetRows, intentRows] = await Promise.all([
                    tx<{ tag_id: string; polarity: string }[]>`
                      select distinct tag_id, polarity from network.entity_tags
                      where app_id = ${rt.app.id} and member_id = ${memberId} and entity_type = 'member'
                      order by tag_id limit 30`.catch(() => []),
                    tx<{ kind: string; value: string }[]>`
                      select kind, value from network.facets
                      where app_id = ${rt.app.id} and member_id = ${memberId}
                        and kind in ('availability_pattern', 'boundary') and status = 'confirmed'
                      order by observed_at desc, id limit 20`.catch(() => []),
                    tx<{ objective: string }[]>`
                      select objective from network.intents
                      where app_id = ${rt.app.id} and member_id = ${memberId} and status = 'active'
                      order by created_at desc, id limit 10`.catch(() => []),
                  ]);
                  return { tagRows, facetRows, intentRows };
                }).catch(() => ({ tagRows: [], facetRows: [], intentRows: [] })),
              ]);
              const entityTags = profileDetails.tagRows
                .filter(r => r.polarity !== "avoids" || SELF_AVOIDANCE_DISPLAY_TAGS.has(r.tag_id))
                .map(r => TAG_BY_ID.get(r.tag_id)?.label ?? r.tag_id);
              const availability = profileDetails.facetRows.filter(f => f.kind === "availability_pattern").map(f => f.value);
              const redLines = profileDetails.facetRows.filter(f => f.kind === "boundary").map(f => f.value);
              const activeLanes = domainRows
                .filter(d => d.enabled)
                .map(d => DOMAIN_LABELS[d.domain] ?? d.domain);
              const activeIntents = profileDetails.intentRows.map(i => i.objective);
              const googleConnected = connectedSourceRows.some(s => s.provider === "google" && s.status === "connected");
              body = savedProfileText(rt.app, own.membership, age, {
                entityTags,
                redLines,
                availability,
                activeLanes,
                activeIntents,
                ...(googleConnected ? { googleConnected: true } : {}),
              });
              break;
            }
            default:
              return "handled" as const;
          }
          rt.system(memberId, `sys:${rowId}`, body, "reply", "profile_read");
          return "handled" as const;
        } finally {
          rt.replyingTo = undefined;
        }
      }
      const stageIntent = signedDirect && rt.signedMemberTurn(memberId, rowId) ? (intent: Intent) => {
        rt.unit.memberCommand = tx => this.saveCofounderIntent(tx, rt, rowId, signedDirect.from, intent);
      } : undefined;
      try {
        const replyToDeliveryId = !keyword && !fromAssistant && ev.replyToMessageId !== undefined
          && n.member(memberId).awaiting?.kind === "probe" ? await this.resolveThreadParent(rt, memberId, ev) : undefined;
        const textSignup = !!signedDirect && !!stageIntent && !keyword && rt.app.id === "ntwrk" && n.member(memberId).awaiting?.kind === "interview"
          && (await this.people.lastConsent(signedDirect.from, rt.app.id)).app?.source === "inbound_message";
        rt.identityCheckLink = await this.identityCheckLink(rt.app, ev.from);
        disposition = await n.onInbound({ id: rowId, memberId, body: ev.text, ts: signedDirect ? Math.min(t, ev.receivedAt) : t, channel,
          ...(signedDirect ? { signedReceivedAt: ev.receivedAt, textSignup } : {}),
          ...(replyToDeliveryId === undefined ? {} : { replyToDeliveryId }),
          ...(keyword ? { keyword } : {}), ...(fromAssistant ? { source: "mcp" as const, ...(allowOnboardingReply ? { allowOnboardingReply: true } : {}) } : {}) }, stageIntent, reportReply?.choice);
      } finally { rt.replyingTo = undefined; rt.identityCheckLink = undefined; }
      if (rt.unit.memberCommand) return "cofounder_intent" as const;
      // Carrier keywords: the app's own confirmation (packages/platform apps.ts). START gets the Network's own welcome back.
      if (systemReply) rt.system(memberId, `sys:${rowId}`, systemReply);
      if (keyword === "STOP") rt.unit.optOut.set(memberId, true);
      if (keyword === "START") {
        rt.unit.optOut.set(memberId, false);
        const startCopy = this.copyOf(rt.app);
        for (const s of rt.unit.sends) {
          if (s.memberId === memberId && (s.body === startCopy.stopWelcomeBack || s.body === startCopy.stopWelcomeBackPaused)) {
            s.kind = "compliance";
          }
        }
      }
      if (n.isDeclined(memberId)) {
        // Under the join age: nothing is kept. The one kind decline still goes out, as a policy notice the queue does not hold back.
        rt.unit.forget.add(memberId);
        for (const s of rt.unit.sends) if (s.memberId === memberId) s.kind = "compliance";
      } else {
        for (const s of rt.unit.sends) {
          if (s.memberId === memberId && isStaticComplianceCopy(rt.app, s.body)) s.kind = "compliance";
        }
      }
      if (rt.unit.memberInvitation) {
        rt.unit.privateInviteTurn = true;
        return rt.unit.memberInvitation.status === "issued" ? "member_invitation" : "member_invitation_review";
      }
      return keyword || systemReply ? "handled" as const : disposition;
    }, !fromAssistant && !kw && !calendarPreferenceCommand(ev.text) && this.inboundTurn()?.memberId === memberId
      ? { kind: "member", memberId, reschedule: parseRescheduleCommand(ev.text, tzForCity(rt.city)),
        namedReschedule: { text: ev.text, timeZone: tzForCity(rt.city), receivedAt: ev.receivedAt } } : undefined);
    if (tagSyncJob?.removedTagIds.length) {
      await propagateSharedUpdateToEnabledLanes(
        this.unifiedProfileDeps(),
        tagSyncJob.personId,
        rt.app.id,
        tagSyncJob.age ?? ADULT_AGE,
        { removeTags: tagSyncJob.removedTagIds },
      ).catch(() => {});
      await dropSharedTags(this.sharedGroupDeps(), tagSyncJob.personId, tagSyncJob.removedTagIds);
    }
    if (tagSyncJob?.explicitCliAdd && tagSyncJob.addedTagIds.length) {
      await rt.unitOfWork(n => { n.learnSharedTags(memberId, tagSyncJob!.addedTagIds); }).catch(() => {});
      await shareExplicitTagsWithGroups(this.sharedGroupDeps(), rt.app.id, tagSyncJob.e164, tagSyncJob.addedTagIds)
        .catch(e => this.log(`[groups] explicit tags not shared: ${(e as Error).message}`));
    }
    if (droppedFacts) await dropSharedTags(this.sharedGroupDeps(), droppedFacts.personId, droppedFacts.tags, rt.app.id);
    return outcome;
  }

  // spec/memberRequest.md, "A member who lacks their own identity check hears about it once"
  private async identityCheckLink(app: AppInfo, from: string): Promise<string | undefined> {
    if (!isFriendshipDomain(app.id) || !this.env.STRIPE_SECRET_KEY?.trim() || !this.env.STRIPE_IDENTITY_WEBHOOK_SECRET?.trim()) return undefined;
    const e164 = normalizePhone(from);
    const network = e164 && await this.accounts.activeMembership(this.apps.ntwrk, { e164, personId: null });
    return `${this.siteOrigin(network ? this.apps.ntwrk : app)}/connect?check=id`;
  }

  private async cofounderIntentOwner(tx: SQL, rt: NetworkRuntime, memberId: MemberId, e164: string): Promise<boolean> {
    const accounts = this.accountsFor(tx);
    const binding = await memberCommandOwner(tx, accounts, { app: rt.app, memberId, e164 });
    return !!binding?.member && canBeMatched(await accounts.lowestAge(e164, binding.person));
  }

  private async saveCofounderIntent(tx: SQL, rt: NetworkRuntime, rowId: string, e164: string, intent: Intent) {
    const app = rt.app.id;
    const adult = await this.cofounderIntentOwner(tx, rt, intent.memberId, e164);
    if (!canSaveCofounderIntent(app, rt.signedMemberTurn(intent.memberId, rowId), true, adult)) return;
    // The owner row remains locked while this app checks for a prior active or paused goal and saves the new one.
    const rows = await tx<{ status: Intent["status"]; created_at: Date; horizon_days: number }[]>`select status, created_at, horizon_days
      from network.intents where app_id=${app} and member_id=${intent.memberId} and objective=${intent.objective}
        and category=${intent.category} and details=${intent.details} and status in ('active', 'paused')
      order by created_at desc, id`;
    const existing = rows.map(row => standingIntentPhaseAt({
      status: row.status, createdAt: new Date(row.created_at).getTime(), horizonDays: row.horizon_days,
    }, intent.createdAt)).find(cofounderIntentBlocksNew);
    if (!existing) {
      await tx`insert into network.intents (app_id, id, member_id, objective, category, details, horizon_days, status, created_at)
        values (${app}, ${intent.id}, ${intent.memberId}, ${intent.objective}, ${intent.category}, ${intent.details},
          ${intent.horizonDays}, ${intent.status}, ${new Date(intent.createdAt)})`;
    }
    const reply = "I noted your cofounder goal. Say LIST MY INTENTS to check it. I'll ask before any introduction.";
    rt.unit.atomicReply = "cofounder_intent";
    rt.collectedMemberReply(intent.memberId, `sys:${rowId}`, reply, "cofounder_intent");
  }

  private async profileFactPage(tx: SQL, owner: { app: AppId; memberId: MemberId }, page: number): Promise<string> {
    const result = await this.profileFactEdits.list(tx, owner, (page - 1) * MEMBER_FACT_PAGE_SIZE);
    return memberFactListText({ page, ...result });
  }

  private async replyToProfileFactEdit(tx: SQL, rt: NetworkRuntime, memberId: MemberId, rowId: string, command: MemberFactCommand): Promise<{ id: string; body: string; droppedTags?: string[] }> {
    const owner = { app: rt.app.id, memberId };
    const unavailable = memberFactReply("unavailable");
    if (command.kind === "list") return { id: `fact-list:${rowId}`, body: await this.profileFactPage(tx, owner, command.page) };
    if (command.kind === "confirm" || command.kind === "cancel") {
      const id = `fact-edit:${rowId}`;
      if (command.kind === "cancel") {
        const cancelled = await this.profileFactEdits.cancel(tx, owner, command.draft);
        if (cancelled) {
          await tx`update platform.inbound set response=null,replies='[]'::jsonb,receipt=null,receipt_hash=null
            where app_id=${owner.app} and member_id=${memberId} and status='done' and response->>'reason'='profile_fact_edit'
              and replies->0->>'id' like 'fact-draft:%'`;
        }
        return { id, body: cancelled ? memberFactReply("cancelled") : unavailable };
      }
      const result = await this.profileFactEdits.confirm(tx, owner, command.draft);
      if (!result) return { id, body: unavailable };
      await rt.clearProfileFactProjections(tx, memberId, result);
      await tx`update platform.inbound set response=null,replies='[]'::jsonb,receipt=null,receipt_hash=null
        where app_id=${owner.app} and member_id=${memberId} and status='done' and response->>'reason'='profile_fact_edit'
          and (replies->0->>'id' like 'fact-list:%' or replies->0->>'id' like 'fact-draft:%')`;
      const { change, previousTags } = result;
      const kept = change.kind === "correct" ? sharedFactTags(change.value) : change.kind === "scope" && change.scope !== "agent_private" ? previousTags : [];
      return { id, body: memberFactReply("saved"), droppedTags: previousTags.filter(tag => !kept.includes(tag)) };
    }
    if (command.kind === "invalid") return { id: `fact-edit:${rowId}`, body: memberFactReply("invalid") };
    const { ref, ...change } = command;
    const resolvedRef = /^\d+$/.test(ref) ? await this.resolveNumberedFactRef(tx, owner, Number(ref)) : ref;
    const draft = resolvedRef ? await this.profileFactEdits.stage(tx, owner, { reference: resolvedRef, change }) : undefined;
    if (!draft) return { id: `fact-edit:${rowId}`, body: unavailable };
    return { id: `fact-draft:${rowId}`, body: memberFactEditPrompt({ draft: draft.code, fact: draft.fact, change: draft.change }) };
  }

  private async resolveNumberedFactRef(tx: SQL, owner: { app: AppId; memberId: MemberId }, itemNumber: number): Promise<string | undefined> {
    if (!Number.isSafeInteger(itemNumber) || itemNumber < 1) return undefined;
    const { facts } = await this.profileFactEdits.list(tx, owner, itemNumber - 1);
    return facts[0]?.reference;
  }

  private async profileFactReplyCurrent(input: TurnRequest, reply: Extract<TurnResponse, { outcome: "handled" }>): Promise<boolean> {
    const { app, memberId } = reply;
    const rt = app && memberId ? await this.runtimeOfMember(app, memberId) : undefined;
    const command = memberFactCommand(input.text);
    if (!rt || !memberId || !command || reply.replies.length !== 1 || reply.replyIds?.length !== 1) return false;
    return rt.scoped(async tx => {
      const owner = { app: rt.app.id, memberId };
      const binding = await memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from });
      if (!binding?.member) return false;
      const id = reply.replyIds![0]!;
      const body = reply.replies[0]!;
      let current = false;
      if (command.kind === "list") {
        current = id.startsWith("fact-list:") && body === await this.profileFactPage(tx, owner, command.page);
      } else if (id.startsWith("fact-draft:")) {
        const code = /\nReply CONFIRM FACT EDIT (pfc_[a-p]{32})\b/.exec(body)?.[1];
        current = !!code && await this.profileFactEdits.stageIsCurrent(tx, owner, code);
      } else {
        current = id.startsWith("fact-edit:");
      }
      return profileFactEditMayReplay(true, true, current);
    });
  }

  private async replyToExpectedInvitation(tx: SQL, rt: NetworkRuntime, memberId: MemberId, sender: string, messageId: string,
    command: MemberInviteDeliveryCommand): Promise<void> {
    const app = rt.app.id;
    if (!await this.invitationOwner(tx, rt.app, memberId, sender)) return;
    const adapter = this.expectedInvitationCarrier(rt);
    let reply = memberInviteDeliveryReply("invalid");
    if (!adapter && (command.kind === "stage" || command.kind === "confirm")) {
      reply = memberInviteDeliveryReply("forwarding");
    } else if (command.kind === "stage") {
      const hash = isMemberInvitationLink(rt.app, command.link) && memberInvitationHash(this.hashKey, app, command.link.slice(-43));
      const draft = hash && command.e164 !== sender && await this.expectedInvitations.stage(tx, {
        app, inviterMemberId: memberId, tokenHash: hash, to: command.e164, link: command.link,
      });
      reply = draft ? memberInviteDeliveryPrompt(draft.code) : memberInviteDeliveryReply("unavailable");
    } else if (command.kind === "confirm" && adapter) {
      let body: string | undefined;
      await this.expectedInvitations.confirm(tx, {
        app, inviterMemberId: memberId, code: command.reference, transportAvailable: !!adapter,
      }, async (draftTx, pending) => {
        if (pending.to === sender || !await this.eligibleExpectedInviteRecipient(draftTx, app, pending.to)) return false;
        body = await this.expectedInvitationText(draftTx, rt.app, memberId, pending.link);
        return body !== undefined;
      }, async (draftTx, pending) => {
        if (!body) throw new Error("Expected invitation copy is unavailable");
        await adapter.queue.enqueue(draftTx, [{id: pending.id, to: pending.to, kind: "transactional", text: body, city: rt.city}]);
        return body;
      });
      reply = memberInviteDeliveryReply("queued");
    }
    rt.unit.atomicReply = "member_invitation_delivery";
    rt.collectedMemberReply(memberId, `invite-vouch:${messageId}`, reply, "member_invitation_delivery");
  }

  private async expectedInvitationReplyCurrent(tx: SQL, rt: NetworkRuntime, memberId: MemberId, text: string, replies: string[]): Promise<boolean> {
    const command = memberInviteDeliveryCommand(text);
    if (command?.kind !== "stage") return true;
    const [body] = replies;
    if (replies.length !== 1 || !body) return false;
    if (body === memberInviteDeliveryReply("forwarding") || body === memberInviteDeliveryReply("unavailable")) return true;
    const code = memberInviteDeliveryPromptCode(body);
    return !!code && await this.expectedInvitations.challengeCanReplay(tx, {
      app: rt.app.id, inviterMemberId: memberId, link: command.link, to: command.e164, code, transportAvailable: !!this.expectedInvitationCarrier(rt),
    });
  }

  private async replyToInvitationReview(tx: SQL, rt: NetworkRuntime, memberId: MemberId, sender: string, messageId: string, id: string): Promise<void> {
    const now = this.clock.now();
    if (!await this.invitationOwner(tx, rt.app, memberId, sender)) return;
    const approved = await findApprovedMemberInvitationReview(tx, rt.app.id, id, memberId, now);
    const replyId = `sys:${messageId}`;
    // A held request returns its link only for the current approval presented in this owner's signed turn.
    if (memberInviteHeldLinkMayRelease(rt.signedMemberTurn(memberId, messageId), !!approved) && approved) {
      const staged = this.invitationLink(rt.app, memberId, approved.relationship, approved, now, id);
      rt.unit.memberInvitation = staged;
      rt.collectedMemberReply(memberId, replyId, this.copyOf(rt.app).forwardInvite(staged.url), "member_invitation", [staged.url]);
      return;
    }
    const status = await memberInvitationReviewStatus(tx, rt.app.id, id, memberId, now);
    const text = status === "pending" ? "Your invitation is still waiting for review."
      : status === "denied" ? "Your invitation was not approved."
      : status === "released" ? "You already received the forwarding link." : "I couldn't find a current invitation with that code.";
    rt.collectedMemberReply(memberId, `invite-vouch:${replyId}`, text, "member_invitation_vouch");
  }

  private async replyToHomeHelp(tx: SQL, rt: NetworkRuntime, memberId: MemberId, sender: string, messageId: string, command: BoundedHomeHelpCommand): Promise<void> {
    if (!await this.homeHelpSender(tx, rt, memberId, sender)) return;
    const reply = (text: string, recorded = false) => {
      if (recorded) rt.unit.atomicReply = "bounded_home_help";
      rt.collectedMemberReply(memberId, `home-help:${messageId}`, text, "bounded_home_help");
    };
    if (!rt.net.allowedCategories.has("help")) return reply("This app does not take home-help requests.");
    if (command.kind === "invalid") return reply(BOUNDED_HOME_HELP_CLARIFICATION);
    const app = rt.app.id;
    if (command.kind === "offer" || command.kind === "withdraw_offer") {
      if (!homeHelpOfferChangeAllowed(true, rt.signedMemberTurn(memberId, messageId))) return;
      if (command.kind === "withdraw_offer") {
        await tx`delete from network.facets where app_id=${app} and member_id=${memberId} and kind='offer' and 'moving_help'=any(tags)`;
        await this.homeHelpRecipientStopped(tx, app, memberId);
        return reply("Your moving-help offer is withdrawn.", true);
      }
      const now = new Date(this.clock.now());
      await tx`insert into network.facets (app_id,id,member_id,kind,value,tags,privacy_scope,provenance,source,status,confidence,valid_from,observed_at)
        values (${app},${`${memberId}:home-help-offer`},${memberId},'offer','I can help move furniture or carry boxes.',
          ${tx.array(["moving_help"], "TEXT")},'matchable','said','home_help_command','confirmed',1,${now},${now})
        on conflict (id) do update set status='confirmed',valid_from=${now},valid_to=null,observed_at=${now}`;
      return reply("I've saved your offer to help move furniture or carry boxes. You can withdraw it at any time.", true);
    }
    const store = new BoundedHomeHelp(this.homeHelpAuthority(), () => this.clock.now());
    if (command.kind === "close") {
      const closed = await store.close(tx, { app, id: command.id, revision: command.revision, actor: { kind: "owner", requesterId: memberId } });
      return reply(closed ? "Your home-help plan is closed." : "I couldn't find that current home-help plan.", closed);
    }
    const owner = { app, requesterId: memberId, detailsConfirmed: true, alternativeChecked: true };
    const existing = command.kind === "revise" ? await store.readOwnerDraft(tx, { ...owner, id: command.id, revision: command.revision }) : undefined;
    if (command.kind === "revise" && !existing) return reply("I couldn't find that current home-help plan.");
    const draft = boundedHomeHelpDraft(command.draft, this.clock.now(), { reviewSlaHours: DEFAULT_SLA_HOURS[app], previousExpiresAt: existing?.expiresAt });
    if (!draft) return reply(BOUNDED_HOME_HELP_CLARIFICATION);
    const recorded = command.kind === "submit" ? await store.submit(tx, { ...owner, id: randomUUID(), draft })
      : await store.revise(tx, { ...owner, id: command.id, revision: command.revision, draft });
    if (!recorded) return reply("I couldn't record that home-help plan. Check the time and current revision.");
    reply(`Home-help plan ${homeHelpPlanCode(recorded.id)}, revision ${recorded.revision}, is ready for staff to consider. Leave out the street address.`, true);
  }

  private async replyToHomeHelpConsent(tx: SQL, rt: NetworkRuntime, actor: { memberId: MemberId; e164: string },
    messageId: string, receivedAt: number, command: BoundedHomeHelpConsentCommand): Promise<void> {
    if (!await boundedHomeHelpSenderCurrent(this.accountsFor(tx), rt.app, actor)) return;
    const responseId = `home-help-consent-reply:${messageId}`;
    if (command.kind === "invalid") {
      rt.collectedMemberReply(actor.memberId, responseId, BOUNDED_HOME_HELP_CONSENT_CLARIFICATION, "bounded_home_help");
      return;
    }
    const key: HomeHelpConsentKey = { app: rt.app.id, id: command.id, revision: command.revision };
    const store = this.homeHelpConsent();
    if (command.kind === "address") {
      const origin = this.siteOrigin(rt.app);
      const reply = await homeHelpAddressReply(tx, store, key, actor.memberId, origin, this.clock.now());
      rt.collectedMemberReply(actor.memberId, responseId, reply.body, "bounded_home_help", reply.link ? [reply.link] : []);
      return;
    }
    await reconcileHomeHelpDelivery(tx, store, key.app, actor.memberId, key);
    const result = await store.respond(tx, { ...key, actor, decision: command.decision, receivedAt });
    if (result) rt.unit.atomicReply = "bounded_home_help";
    rt.collectedMemberReply(actor.memberId, responseId, boundedHomeHelpConsentReply(result, key), "bounded_home_help");
  }

  private async stop(kw: "stop" | "stop_all", from: string, app: AppInfo, rt: NetworkRuntime, ref: string, line: string | undefined,
    ev?: Extract<ChannelEvent, { kind: "message" }>): Promise<InboundOutcome> {
    const e164 = normalizePhone(from), t = this.clock.now();
    await rt.identities();
    const memberId = rt.memberOf(from);
    const receivedAt = this.consentAt(ev);
    const { event, reply } = keywordEvent(kw, e164 ?? from, app, await this.stopAt(e164, app, "global", receivedAt), { line, ref });
    const turn = this.inboundTurn();
    if (e164 && event) {
      await this.accounts.recordCarrierStop(event, {
        receivedAt, signedSender: !!turn && normalizeAddress(from) === normalizeAddress(turn.from),
      });
      await recordBridgeSuppressionDigest(this.sql, this.env, {
        channel: "phone",
        rawContact: e164,
        source: "network",
        reason: "stopped",
        permanent: true,
        phoneHash: this.phoneKey(e164),
        atMs: event.at,
      }).catch(() => {});
    }
    if (turn && event) turn.consent = {state: "opted_out", scope: "all", app: null, at: event.at};
    // The STOP is recorded: its confirmation goes out even if a later step of this turn fails (Inbox.rescueCompliance).
    if (turn && event && reply && normalizeAddress(from) === normalizeAddress(turn.from)) turn.confirmation = {id: `sys:${ref}`, body: reply};
    if (e164) {
      const pKey = this.phoneKey(e164);
      await this.people.deletePending(pKey);
      this.clearPendingPhoneMaps(pKey);
    }
    const resumed = !!(e164 && event) && (await this.accounts.optedIn(app.id, e164));
    if (memberId && resumed) { if (reply) await this.direct(rt, from, reply, `sys:${ref}`, "compliance"); }
    else if (memberId && ev) await this.memberMessage(rt, memberId, ev, ref, kw, reply);
    else if (memberId) await rt.unitOfWork(async n => { await n.onInbound({ id: ref, memberId, body: "STOP", ts: t, channel: "imessage", keyword: "STOP" }); rt.unit.optOut.set(memberId, true); });
    else if (reply) await this.direct(rt, from, reply, `sys:${ref}`, "compliance");
    const person = e164 ? await this.accounts.personFor(e164) : undefined;
    if (person) await this.stopped(app, person.id, "global", memberId ? { rt, memberId } : undefined, e164);
    else {
      // A member from before the platform (no person): every app where this address is a member.
      for (const other of this.runtimes.values()) {
        if (other === rt) continue;
        await other.identities();
        const id = other.memberOf(from);
        if (id) await other.unitOfWork(async n => { await n.onInbound({ id: `${ref}:${other.id}`, memberId: id, body: "STOP", ts: t, channel: "imessage", keyword: "STOP" }); other.unit.optOut.set(id, true); });
      }
    }
    return memberId ? "handled" : "stopped";
  }

  /** The adapter that speaks for the shared line (receipts, line safety, engagement): the queue tables are one per line. */
  private lineAdapter(): ChannelAdapter | undefined {
    for (const rt of this.runtimes.values()) if (rt.adapter.enqueue) return rt.adapter;
    return undefined;
  }

  private async stopAt(e164: string | undefined, app: AppInfo, scope: StopScope, receivedAt: number): Promise<number> {
    let at = receivedAt;
    if (!e164) return at;
    for (const id of scope === "global" ? Object.keys(this.apps) as AppId[] : [app.id])
      for (const e of await this.people.consentEvents(e164, id)) if (e.state === "opted_in" && !e.ref && e.at > at) at = e.at;
    return at;
  }

  /**
   * The time of a consent event that an inbound message causes. In a signed turn it is the gateway's
   * receipt time (never later than now), so the ledger orders STOP, START, leave and joins by when the
   * person sent them, not by when a retry arrived. On the legacy webhook (handled in order per sender) it is now.
   */
  private consentAt(ev?: { receivedAt: number }): number {
    const now = this.clock.now();
    return this.inboundTurn() && ev && Number.isSafeInteger(ev.receivedAt) && ev.receivedAt > 0 ? Math.min(ev.receivedAt, now) : now;
  }

  /**
   * One fixed text to someone who is not a member here. Nothing is stored. `kind`: "compliance" only for
   * a keyword or leave confirmation and the under-age decline; "reply" for an answer to their own message; "transactional" for a
   * text the Network starts (README "Direct texts" lists every caller).
   */
  private async direct(rt: NetworkRuntime, to: string, body: string, id: string, kind: DirectKind) {
    const turn = this.inboundTurn();
    if (turn && normalizeAddress(to) === normalizeAddress(turn.from)) {
      if (!directReplyCollectable(kind === "compliance", resolveConsent(await this.people.lastConsent(to, rt.app.id)) === "opted_out")) {
        this.log(`[inbound] a ${kind} direct text to a number opted out of ${rt.app.id} was not collected (${id})`);
        return;
      }
      await this.collectDirect(rt, to, {id, body, kind: kind === "compliance" ? "compliance" : "reply"});
      return;
    }
    await rt.adapter.direct(to, body, id, kind);
  }

  private sendAgeRefusal(rt: NetworkRuntime, to: string, rowId: string): Promise<void> {
    const body = this.inboundTurn() && rt.app.id === "ntwrk"
      ? (allowMinorsFromEnv(this.env) ? UNDER_MIN_AGE_DECLINE : UNDER_18_AGE_DECLINE)
      : rt.app.brand.underAge;
    return this.direct(rt, to, body, `sys:${rowId}`, "compliance");
  }

  private collectDirect(rt: NetworkRuntime, to: string, reply: CollectedReply): Promise<boolean> {
    return this.sql.begin(async tx => {
      const origin = `${this.siteOrigin(rt.app)}/`;
      const ownLinks = reply.body.split(/\s+/).filter(token => token.startsWith(origin));
      const reasons = await collectedReplyGuard(rt.adapter).collectedLeaks(tx, {id: reply.id, to, kind: reply.kind, text: reply.body, ...(ownLinks.length ? {contactAllow: ownLinks} : {})});
      if (!collectedReplyMayLeave(reasons.length)) {
        this.log(`[alert] a direct reply failed the collected leak guard (${rt.id}, ${reply.id})`);
        return false;
      }
      await this.inbox.collect(tx, [reply]);
      return true;
    });
  }

  /**
   * The open offer after a restart, from the saved join. A saved join that is older than a membership of the person
   * is a sign-up that still waits, and no offer.
   */
  private async savedLaneOffer(e164: string, saved: PendingText): Promise<LaneOffer | undefined> {
    const person = await this.accounts.personFor(e164);
    if (!person || saved.name === null || saved.age === null) return undefined;
    const joined = (await this.people.memberships(person.id)).filter(m => m.app !== saved.app && m.state !== "removed" && m.state !== "invited");
    if (!joined.length || joined.some(m => m.joinedAt === null || m.joinedAt > saved.at)) return undefined;
    return { app: saved.app, firstName: saved.name, age: saved.age, ...(saved.homeCity ? { homeCity: saved.homeCity } : {}), at: saved.at };
  }

  /** Store the age that a text states about its sender, with the readers and the limits of the chat. Returns that age. */
  private async recordOwnAge(e164: string, person: Person, text: string): Promise<number | undefined> {
    const dayKey = BirthDay.earliestDayKeyOf(this.clock.now());
    const birthDate = birthDateStated(text, dayKey);
    const birthAge = birthDate === undefined ? undefined : ageOnDay(birthDate, dayKey);
    const stated = agesStated(text);
    const { effective } = await this.accounts.knownAges(e164, person);
    const age = lowestAge(birthAge, stated.age, birthYearAge(text, dayKey, [effective, birthAge, stated.age]));
    if (birthDate !== undefined && birthdayRecorded(birthDate, dayKey)) await this.accounts.recordBirthDate(e164, person, birthDate);
    if (age === undefined || !profileAgeCounts(age === birthAge || age === stated.explicit, false, canBeMatched(age))) return undefined;
    await this.accounts.recordAge(e164, person, recordedChatAge(age, minMemberAge, false));
    return age;
  }

  /**
   * Someone who is not a member of this app wrote to it. An invite-only app on its own site or line:
   * one short reply a day, nothing stored. Otherwise (every app on the shared line, The Network
   * included when no keyword named an app): ask for first name and age; when both came and the age
   * check passes, the person (if new), the membership, the consent event and the network member are
   * created, and the Network welcomes them. A join to The Network with no keyword then asks what they
   * are looking for. Under the join age: the kind decline, nothing stored for this app.
   */
  private async join(rt: NetworkRuntime, app: AppInfo, e164: string, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string, route: Route): Promise<InboundOutcome> {
    const key = this.phoneKey(e164);
    const t = this.clock.now();
    const c = this.copyOf(app);
    const person = await this.accounts.personFor(e164);
    // A banned number or person never joins any app; nothing is stored and nothing is answered.
    const ban = stepTextJoin(textJoinInitial, { type: "checkJoinBan", banned: await this.accounts.banned(e164, person) });
    if (ban.phase !== "AwaitingInvite") { this.log(`[inbound] a banned number wrote to ${app.id}: not joined, not stored`); return "held"; }
    const existing = person ? await this.people.getMembership(person.id, app.id) : undefined;
    const invited = existing?.state === "invited";
    const sharedNetwork = route.shared && app.id === "ntwrk";
    const dayKey = BirthDay.earliestDayKeyOf(t);
    const joinDraftMatch = parseJoinWithDraft(ev.text, this.apps);
    const draftKey = `${key}:${app.id}`;
    let capturedBareDraft = false;
    if (joinDraftMatch && joinDraftMatch.app === app.id) {
      this.pendingJoinDrafts.set(draftKey, { app: app.id, draft: joinDraftMatch.draft, at: t });
    } else if (!joinDraftMatch && looksLikeBareProfileDraft(ev.text)) {
      this.pendingJoinDrafts.set(draftKey, { app: app.id, draft: ev.text.trim(), at: t });
      capturedBareDraft = true;
    }
    const storedJoinDraft = this.pendingJoinDrafts.get(draftKey);
    const activeJoinDraft = storedJoinDraft && t - storedJoinDraft.at < PENDING_MS ? storedJoinDraft.draft : undefined;
    if (storedJoinDraft && !activeJoinDraft) this.pendingJoinDrafts.delete(draftKey);
    const lastConsent = await this.people.lastConsent(e164, app.id);
    const optedOutConsent = resolveConsent(lastConsent) === "opted_out";
    const appLeaveOptOut = isAppScopedLeaveOptOut(lastConsent);

    // Founder Decision #2: an existing verified account adding a new door/lane NEVER re-asks name/DOB
    // from scratch, while ALWAYS requiring explicit consent + recording that lane's own consent wording.
    if (person && (!existing || existing.state === "removed" || existing.state === "invited")) {
      const otherActive = (await this.people.memberships(person.id)).filter(m => m.app !== app.id && m.state !== "removed" && m.state !== "invited");
      if (otherActive.length > 0 && app.joinMode !== "invite") {
        // If this app has an older global STOP, check whether the member ALREADY resumed another
        // active app on the shared line strictly after the global STOP (e.g. STOP -> start -> join friends).
        // Without a resumed active app, global STOP hard-blocks and never stashes pending consent.
        const resumedSharedOther = optedOutConsent && !appLeaveOptOut
          && (lastConsent.app === undefined || lastConsent.app.source === "leave")
          ? (await Promise.all(otherActive.map(async m => ({ m, ok: await this.accounts.optedIn(m.app, e164) })))).find(x => x.ok)?.m
          : undefined;
        if (optedOutConsent && !appLeaveOptOut && !resumedSharedOther) {
          return "join_asked";
        }
        const askRt = resumedSharedOther
          ? ((await this.runtimeOfMember(resumedSharedOther.app, resumedSharedOther.memberId)) ?? this.runtimeFor(resumedSharedOther.app) ?? rt)
          : rt;
        // spec/textEnrollment.md, "Confirm age before creating a member": the age in this text counts before the offer is made or answered.
        const ownAge = await this.recordOwnAge(e164, person, ev.text);
        const knownExisting = await this.accounts.knownAges(e164, person);
        const existingAge = lowestAge(knownExisting.effective, ownAge);
        const sharedBase = await collectSharedBaseProfile(this.unifiedProfileDeps(), person.id, app.id);
        const knownName = sharedBase.firstName;
        const suppressed = await this.people.isSuppressed(key);
        const phoneHeld = await this.accounts.held(e164);
        const safetyHeld = await this.accounts.hasActiveSafetyHoldOrQuarantine(person.id);
        const minorSignal = await this.people.minorSignalOpen(person.id);
        const effectiveForApp = existingAge !== undefined && minorSignal && existingAge >= ADULT_AGE ? ADULT_AGE - 1 : existingAge;
        const waitlistOnly = !sharedBase.homeCity
          && otherActive.some(m => typeof m.profile.waitlistCity === "string" && m.profile.waitlistCity.trim().length > 0);
        const ageRefused = effectiveForApp !== undefined && !joinAgeCheck(effectiveForApp, effectiveForApp, app).ok;
        if (ageRefused && (appLeaveOptOut || ownAge !== undefined)) {
          if (suppressed || phoneHeld || safetyHeld) return "held";
          await this.people.deletePending(key, "join");
          this.clearPendingPhoneMaps(key);
          const { ok } = await this.people.hit(`under_age:${app.id}:${key}`, DAY, t, { minGapMs: DAY });
          if (sendAgeDecline(ownAge !== undefined, !ok)) await this.sendAgeRefusal(rt, ev.from, rowId);
          return "under_age";
        }
        if (appLeaveOptOut) {
          if (suppressed || phoneHeld || safetyHeld) return "held";
          if (waitlistOnly && app.id !== "ntwrk") return "held";
          if (!this.isExplicitAppRejoin(ev.text, app.id)) {
            // Non-rejoin text (e.g. unrelated "yes"/"hi") never reactivates a left app; stopHint sends leftHint.
            return "join_asked";
          }
          if (effectiveForApp !== undefined && knownName) {
            this.pendingLaneConsents.delete(draftKey);
            this.pendingJoinDrafts.delete(draftKey);
            await this.people.deletePending(key, "join", app.id);
            const laneHome = sharedBase.homeCity;
            const laneDraft = activeJoinDraft;
            const laneProfile: Record<string, unknown> = {
              ...(laneHome ? { homeCity: laneHome } : {}),
              ...(sharedBase.neighborhood ? { neighborhood: sharedBase.neighborhood } : {}),
              ...(laneDraft ? { about: laneDraft } : {}),
              ...(sharedBase.redLines.length ? { redLines: sharedBase.redLines } : {}),
            };
            const membership: Membership = {
              app: app.id,
              personId: person.id,
              memberId: `${app.id}_${randomUUID()}`,
              state: "active",
              review: null,
              firstName: knownName,
              profile: laneProfile,
              joinedAt: t,
              leftAt: null,
            };
            const joinAt = this.consentAt(ev);
            const admitted = await this.people.admitMembership(membership, {
              e164,
              app: app.id,
              line: ev.to ? normalizeAddress(ev.to) : null,
              state: "opted_in",
              source: "inbound_rejoin",
              wording: app.consent.text,
              wordingVersion: app.consent.version,
              ref: rowId,
              at: joinAt,
            }, key, null);
            if (!admitted) return "held";
            const turn = this.inboundTurn();
            const optedIn = await this.accounts.optedIn(app.id, e164);
            if (turn && optedIn) {
              turn.consent = { state: "opted_in", scope: "app", app: app.id, at: joinAt };
              turn.memberId = membership.memberId;
            }
            rt = this.runtimeForHome(app.id, laneHome ?? rt.city) ?? rt;
            if (!await this.createMember(rt, membership, {
              age: effectiveForApp,
              recordedAge: knownExisting.independent ?? effectiveForApp,
              firstName: knownName,
              homeCity: laneHome,
              neighborhood: sharedBase.neighborhood,
            })) return "held";
            await syncSharedProfileToTarget(this.unifiedProfileDeps(), person.id, {
              app: app.id,
              memberId: membership.memberId,
              runtime: rt,
              age: effectiveForApp,
            }, sharedBase);
            for (const domain of defaultDomainsForBrand(app.id, effectiveForApp)) {
              await this.people.setMemberDomain({ personId: person.id, domain, enabled: true, originBrand: app.id, source: "inbound_rejoin", at: t });
            }
            if (laneDraft) {
              await this.learnJoinProfile(rt, person.id, e164, membership);
            }
            await rt.unitOfWork(async n => {
              n.registerJoined(membership.memberId as MemberId);
              rt.unit.inbound = { id: rowId, member_id: membership.memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(t) };
              rt.system(membership.memberId, `welcome:${rowId}`, `Welcome back to ${app.name}, ${knownName}. Your shared profile is ready — tell me anything specific you want for ${app.name}, or text STOP anytime to opt out.`, "reply", "info");
            });
            return "joined";
          }
        }
        if (effectiveForApp !== undefined && knownName && !ageRefused) {
          if (suppressed || phoneHeld || safetyHeld) return "held";
          const saved = await this.pendingOf(e164, "join", app.id);
          const pendingLane = this.pendingLaneConsents.get(draftKey) ?? (saved && await this.savedLaneOffer(e164, saved));
          const freshPending = pendingLane && t - pendingLane.at < PENDING_MS ? pendingLane : undefined;
          const keepOffer = async (offer: Omit<LaneOffer, "at">) => {
            this.pendingLaneConsents.set(draftKey, { ...offer, at: t });
            await this.people.putPending({
              phoneHash: key,
              kind: "join",
              app: app.id,
              name: offer.firstName,
              age: offer.age,
              ...(offer.homeCity ? { homeCity: offer.homeCity } : {}),
              at: t,
            });
          };
          if (!freshPending) {
            if (resumedSharedOther && !this.isExplicitAppRejoin(ev.text, app.id)) {
              return "join_asked";
            }
            await keepOffer({
              app: app.id,
              firstName: knownName,
              age: effectiveForApp,
              homeCity: sharedBase.homeCity,
              ...(activeJoinDraft ? { draft: activeJoinDraft } : {}),
            });
            await this.direct(askRt, ev.from, `You already have a Network account as ${knownName}. Reply yes to turn on ${app.name}: ${app.consent.text}`, `sys:${rowId}`, "reply");
            return "join_asked";
          }
          const trimmedReply = ev.text.trim();
          if (/^(?:no|nope|nah|cancel|skip|never ?mind)\b/i.test(trimmedReply)) {
            this.pendingLaneConsents.delete(draftKey);
            this.pendingJoinDrafts.delete(draftKey);
            await this.people.deletePending(key, "join", app.id);
            await this.direct(askRt, ev.from, `Okay, I left ${app.name} off.`, `sys:${rowId}`, "reply");
            return "handled";
          }
          if (/^(?:yes|yeah|yep|yup|sure|ok|okay|confirm|turn it on|enable it|go ahead)\b/i.test(trimmedReply)) {
            this.pendingLaneConsents.delete(draftKey);
            this.pendingJoinDrafts.delete(draftKey);
            await this.people.deletePending(key, "join", app.id);
            const laneHome = freshPending.homeCity ?? sharedBase.homeCity;
            const laneDraft = freshPending.draft ?? activeJoinDraft;
            const laneProfile: Record<string, unknown> = {
              ...(laneHome ? { homeCity: laneHome } : {}),
              ...(sharedBase.neighborhood ? { neighborhood: sharedBase.neighborhood } : {}),
              ...(laneDraft ? { about: laneDraft } : {}),
              ...(sharedBase.redLines.length ? { redLines: sharedBase.redLines } : {}),
            };
            const membership: Membership = {
              app: app.id,
              personId: person.id,
              memberId: existing?.state === "invited" ? existing.memberId : `${app.id}_${randomUUID()}`,
              state: "active",
              review: null,
              firstName: knownName,
              profile: laneProfile,
              joinedAt: t,
              leftAt: null,
            };
            const joinAt = this.consentAt(ev);
            const admitted = await this.people.admitMembership(membership, {
              e164,
              app: app.id,
              line: ev.to ? normalizeAddress(ev.to) : null,
              state: "opted_in",
              source: "inbound_lane_consent",
              wording: app.consent.text,
              wordingVersion: app.consent.version,
              ref: rowId,
              at: joinAt,
            }, key, null);
            if (!admitted) return "held";
            const turn = this.inboundTurn();
            const optedIn = await this.accounts.optedIn(app.id, e164);
            if (turn && optedIn) turn.consent = { state: "opted_in", scope: "app", app: app.id, at: joinAt };
            rt = this.runtimeForHome(app.id, laneHome ?? rt.city) ?? rt;
            if (!await this.createMember(rt, membership, {
              age: effectiveForApp,
              recordedAge: knownExisting.independent ?? effectiveForApp,
              firstName: knownName,
              homeCity: laneHome,
              neighborhood: sharedBase.neighborhood,
            })) return "held";
            await syncSharedProfileToTarget(this.unifiedProfileDeps(), person.id, {
              app: app.id,
              memberId: membership.memberId,
              runtime: rt,
              age: effectiveForApp,
            }, sharedBase);
            for (const domain of defaultDomainsForBrand(app.id, effectiveForApp)) {
              await this.people.setMemberDomain({ personId: person.id, domain, enabled: true, originBrand: app.id, source: "inbound_lane_consent", at: t });
            }
            if (laneDraft) {
              await this.learnJoinProfile(rt, person.id, e164, membership);
            }
            await rt.unitOfWork(async n => {
              n.registerJoined(membership.memberId as MemberId);
              rt.unit.inbound = { id: rowId, member_id: membership.memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(t) };
              rt.system(membership.memberId, `welcome:${rowId}`, `You’re now on ${app.name}, ${knownName}. Your shared profile is ready — tell me anything specific you want for ${app.name}.`, "reply", "info");
            });
            await this.people.putPending({ phoneHash: key, kind: "share", app: app.id, name: null, age: null, at: t });
            return "joined";
          }
          await keepOffer({ ...freshPending, age: effectiveForApp });
          await this.direct(askRt, ev.from, `Reply yes to turn on ${app.name}, or no to cancel.`, `sys:${rowId}`, "reply");
          return "join_asked";
        }
      }
    }
    let soloRejoinAfterLeave = false;
    if (appLeaveOptOut && app.joinMode !== "invite") {
      if (!this.isExplicitAppRejoin(ev.text, app.id)) {
        return "join_asked";
      }
      if (await this.people.isSuppressed(key) || await this.accounts.held(e164) || (person && await this.accounts.hasActiveSafetyHoldOrQuarantine(person.id))) {
        return "held";
      }
      const rejoinFloor = await this.accounts.lowestAge(e164, person);
      const rejoinMinor = person ? await this.people.minorSignalOpen(person.id) : false;
      const rejoinEffective = rejoinFloor !== undefined && rejoinMinor && rejoinFloor >= ADULT_AGE ? ADULT_AGE - 1 : rejoinFloor;
      if (rejoinEffective !== undefined && !canJoinApp(rejoinEffective, app)) {
        await this.people.deletePending(key, "join");
        this.clearPendingPhoneMaps(key);
        const { ok } = await this.people.hit(`under_age:${app.id}:${key}`, DAY, t, { minGapMs: DAY });
        if (sendAgeDecline(false, !ok)) await this.sendAgeRefusal(rt, ev.from, rowId);
        return "under_age";
      }
      const rejoinAt = this.consentAt(ev);
      await this.accounts.recordConsent({
        e164,
        app: app.id,
        line: ev.to ? normalizeAddress(ev.to) : null,
        state: "opted_in",
        source: "rejoin_request",
        wording: app.consent.text,
        wordingVersion: app.consent.version,
        ref: `rejoin:${rowId}`,
        at: rejoinAt,
      }, person?.id);
      const turn = this.inboundTurn();
      if (turn && await this.accounts.optedIn(app.id, e164)) {
        turn.consent = { state: "opted_in", scope: "app", app: app.id, at: rejoinAt };
      }
      soloRejoinAfterLeave = true;
    } else if (optedOutConsent && isGloballyStopped(lastConsent)) {
      return "join_asked";
    }
    const recordJoinAge = async (who: Person | undefined, stated: number, birthKey: number | null | undefined) => {
      if (typeof birthKey === "number" && birthdayRecorded(birthKey, dayKey)) await this.accounts.recordBirthDate(e164, who, birthKey);
      await this.accounts.recordAge(e164, who, stated);
    };
    const first = joinDraftMatch && joinDraftMatch.app === app.id
      ? {}
      : parseJoinText(ev.text, this.appWords(), false, dayKey);
    const statedAge = first.age;
    let invitation = stepTextJoin(ban, { type: "checkInvitation", inviteOnly: app.joinMode === "invite", invited, sharedNetwork, hasAge: statedAge !== undefined });
    if (invitation.phase === "AwaitingInviteAgeRecord" && statedAge !== undefined) {
      await recordJoinAge(person, statedAge, first.birthDate);
      invitation = stepTextJoin(invitation, { type: "recordStatedAge" });
    }
    if (invitation.phase === "InviteRequired") {
      // The same answer whether or not the number uses another app; at most once a day per number.
      const { ok } = await this.people.hit(`invite_only:${app.id}:${key}`, DAY, t, { minGapMs: DAY });
      if (ok) await this.direct(rt, ev.from, app.brand.inviteOnly, `sys:${rowId}`, "reply");
      this.log(`[inbound] not a member of invite-only ${app.id}: ${ok ? "invite-only reply" : "no reply (answered in the last day)"}, not stored`);
      return "invite_only";
    }
    let p = await this.pendingOf(e164, "join");
    if (p && !pendingMatchesApp(p.app, app.id)) p = undefined;
    const smsExtracted = extractSmsAttribution(ev.text);
    const mergedSmsAttribution = {
      ...(p?.attribution ?? {}),
      ...(smsExtracted.attribution ?? {}),
    };
    const hasSmsAttribution = Object.keys(mergedSmsAttribution).length > 0;
    const ask = soloRejoinAfterLeave
      ? `Welcome back! Since I deleted your ${app.name} info when you left, reply with your first name, year born, and zip code (or city) to set it back up. Reply STOP anytime to opt out.`
      : invited ? c.invited(app.minJoinAge) : c.joinAsk(app.minJoinAge);
    if (joinDraftMatch && joinDraftMatch.app === app.id) {
      const floorForDraft = await this.accounts.lowestAge(e164, person);
      if (floorForDraft !== undefined && !canJoinApp(floorForDraft, app)) {
        await this.people.deletePending(key, "join");
        this.clearPendingPhoneMaps(key);
        const { ok } = await this.people.hit(`under_age:${app.id}:${key}`, DAY, t, { minGapMs: DAY });
        if (sendAgeDecline(false, !ok)) await this.sendAgeRefusal(rt, ev.from, rowId);
        return "under_age";
      }
      await this.people.putPending({
        phoneHash: key,
        kind: "join",
        app: app.id,
        name: p?.name ?? null,
        age: p?.age ?? null,
        birthDate: p?.birthDate ?? null,
        ...(p?.homeCity ? { homeCity: p.homeCity } : {}),
        ...(hasSmsAttribution ? { attribution: mergedSmsAttribution } : {}),
        at: t,
      });
      const { count } = await this.people.hit(`join_ask:${app.id}:${key}`, DAY, t);
      if (count <= 3) await this.direct(rt, ev.from, `Got your draft. ${ask}`, `sys:${rowId}`, "reply");
      return "join_asked";
    }
    const correctedZip = p?.name && p.age != null ? zipHomeOf(ev.text) : undefined;
    const correctedMetro = !correctedZip && p?.name && p.age != null ? metroHomeOf(ev.text) : undefined;
    const said: ReturnType<typeof parseJoinText> = correctedZip
      ? { homeCity: correctedZip.city, zip: correctedZip.zip, ...(correctedZip.neighborhood ? { neighborhood: correctedZip.neighborhood } : {}) }
      : correctedMetro
        ? { homeCity: correctedMetro.city, ...(correctedMetro.neighborhood ? { neighborhood: correctedMetro.neighborhood } : {}) }
        : pendingJoinAnswer(ev.text, this.appWords(), dayKey, p);
    const prevGeoRaw = this.pendingJoinGeo.get(key);
    const prevGeo = prevGeoRaw && t - prevGeoRaw.at < PENDING_MS ? prevGeoRaw : undefined;
    if (prevGeoRaw && !prevGeo) this.pendingJoinGeo.delete(key);
    const joinZip = said.zip ?? prevGeo?.zip;
    const joinNeighborhood = said.neighborhood ?? prevGeo?.neighborhood;
    if (joinZip || joinNeighborhood) {
      this.pendingJoinGeo.set(key, { ...(joinZip ? { zip: joinZip } : {}), ...(joinNeighborhood ? { neighborhood: joinNeighborhood } : {}), at: t });
    }
    const age = said.unclearDate || said.ageConflict ? undefined : lowestAge(said.age, p?.age);
    const name = said.name ?? p?.name ?? undefined;
    const birthDate = said.birthDate ?? (p?.age !== null ? p?.birthDate ?? undefined : undefined);
    const waitlistCity = app.id === "ntwrk" && said.invalidHome && said.requestedLocation && age !== undefined && canBeMatched(age) && !said.ageConflict
      ? said.requestedLocation
      : undefined;
    const homeCity = waitlistCity ? undefined : (said.homeCity ?? p?.homeCity);
    const effectiveJoinZip = waitlistCity ? undefined : joinZip;
    const effectiveJoinNeighborhood = waitlistCity ? undefined : joinNeighborhood;
    const floor = await this.accounts.lowestAge(e164, person);
    const answer = stepTextJoin(invitation, {
      type: "readJoinAnswer", answerFacts: { hasAge: age !== undefined, hasName: !!name, invalidHome: !!said.invalidHome && !waitlistCity,
        floorRefused: floor !== undefined && !canJoinApp(floor, app) },
    });
    const requestHome = async (): Promise<InboundOutcome> => {
      if (name || age !== undefined) {
        await this.people.putPending({ phoneHash: key, kind: "join", app: app.id, name: name ?? null, age: age ?? null, birthDate: birthDate ?? null, ...(hasSmsAttribution ? { attribution: mergedSmsAttribution } : {}), at: t });
      }
      const cityQuestion = name && age !== undefined ? "Which zip code or city should I use? Launch areas are New York, San Francisco / Bay Area, Los Angeles, Chicago, or Miami." : ALL_LAUNCH_CITIES_HOME_ASK;
      await this.direct(rt, ev.from, cityQuestion, `sys:${rowId}`, "reply");
      return "join_asked";
    };
    const declineAge = async (stated: boolean): Promise<InboundOutcome> => {
      await this.people.deletePending(key, "join");
      this.clearPendingPhoneMaps(key);
      const { ok } = await this.people.hit(`under_age:${app.id}:${key}`, DAY, t, { minGapMs: DAY });
      const send = sendAgeDecline(stated, !ok);
      if (send) await this.sendAgeRefusal(rt, ev.from, rowId);
      this.log(`[inbound] under the join age for ${app.id}: ${send ? "declined" : "no reply (declined in the last day)"}, nothing stored`);
      return "under_age";
    };
    if (answer.phase === "RefuseAge") return declineAge(false);
    // A question during signup must never supply a name or consent. Preserve the
    // pending answer and apply the same recorded age floor and reply limits.
    const question = memberQuestion(ev.text);
    if (question || (p?.age != null && !p.name && /[?？]/u.test(ev.text) && statedAge === undefined) || (sharedNetwork && /[?？]/u.test(ev.text) && statedAge === undefined)) {
      if (floor !== undefined && !canJoinApp(floor, app)) return declineAge(false);
      const info = sharedNetwork && this.inboundTurn() && question && !ev.mediaUrls?.length
        ? publicNetworkAnswer(question.kind) ?? (question.kind === "choice" ? "Friends, dating, and work all happen right here in this thread — nothing is added without your say-so." : "I need an active Network membership to check introductions.")
        : undefined;
      const { count } = await this.people.hit(`join_ask:${app.id}:${key}`, DAY, t);
      const body = info
        ? `${info} To start signup, text "join network".`
        : p?.age != null && !p.name
          ? c.joinNeedName
          : await this.preJoinReply(app, ev.text, count, ask);
      if (count <= 5) await this.direct(rt, ev.from, body, `sys:${rowId}`, "reply");
      return "join_asked";
    }
    if (answer.phase === "AskForHome") return requestHome();
    if (answer.phase === "AskForAge") {
      const nextBirthChoice = said.unclearDate ? said.unclearDate.monthFirstKey : null;
      await this.people.putPending({ phoneHash: key, kind: "join", app: app.id, name: name ?? null, age: null, birthDate: nextBirthChoice, ...(homeCity ? { homeCity: homeCity as City } : {}), ...(hasSmsAttribution ? { attribution: mergedSmsAttribution } : {}), at: t });
      const { count } = await this.people.hit(`join_ask:${app.id}:${key}`, DAY, t);
      const again = said.unclearDate
        ? c.birthdayWhich(said.unclearDate.monthFirst, said.unclearDate.dayFirst)
        : said.needsExactBirthday
          ? "Just to confirm you're 18+, reply with your exact birthday (month, day and year)."
          : capturedBareDraft
            ? `Got your draft. ${ask}`
            : await this.preJoinReply(app, ev.text, count, ask);
      if (count <= 5) await this.direct(rt, ev.from, again, `sys:${rowId}`, "reply");
      return "join_asked";
    }
    if (answer.phase !== "AwaitingAgeRecord" || age === undefined) return "join_asked";
    await recordJoinAge(person, age, birthDate);
    const recorded = stepTextJoin(answer, { type: "recordStatedAge" });
    const known = await this.accounts.knownAges(e164, person);
    const check = joinAgeCheck(age, known.effective, app);
    const ageCheck = stepTextJoin(recorded, { type: "checkTextJoinAge", ageAllowed: check.ok });
    if (ageCheck.phase === "RefuseAge") return declineAge(true);
    if (ageCheck.phase === "AskForHome") return requestHome();
    if (ageCheck.phase === "AskForName") {
      await this.people.putPending({ phoneHash: key, kind: "join", app: app.id, name: null, age, birthDate: birthDate ?? null, ...(homeCity ? { homeCity: homeCity as City } : {}), ...(hasSmsAttribution ? { attribution: mergedSmsAttribution } : {}), at: t });
      await this.direct(rt, ev.from, c.joinNeedName, `sys:${rowId}`, "reply");
      return "join_asked";
    }
    if (ageCheck.phase !== "AwaitingMember" || !name) return "join_asked";
    await this.people.deletePending(key, "join");
    this.pendingJoinGeo.delete(key);
    // Join: the person (new or known), the membership, the opt-in (with the words they answered), then the member and the welcome.
    const who: Person = person ?? (await this.accounts.createPerson(e164, "inbound_message", check.effective ?? age));
    await recordJoinAge(who, age, birthDate);
    const others = (await this.people.memberships(who.id)).filter(m => m.app !== app.id && m.state !== "removed" && m.state !== "invited");
    const kept = existing && existing.state !== "removed" ? existing : undefined;
    this.pendingJoinDrafts.delete(draftKey);
    const membership: Membership = {
      app: app.id, personId: who.id, memberId: textJoinKeepsMemberId(joinMembershipOf(existing?.state)) && existing ? existing.memberId : `${app.id}_${randomUUID()}`,
      state: app.joinMode === "waitlist" ? "onboarding" : "active", review: kept?.review ?? null, firstName: name,
      profile: {
        ...(waitlistCity ? { waitlistCity } : homeCity ? { homeCity } : {}),
        ...(effectiveJoinNeighborhood ? { neighborhood: effectiveJoinNeighborhood } : {}),
        ...(effectiveJoinZip ? { zip: effectiveJoinZip } : {}),
        ...(activeJoinDraft ? { about: activeJoinDraft } : {}),
      },
      joinedAt: t, leftAt: null,
    };
    const joinAt = this.consentAt(ev);
    const admitted = await this.people.admitMembership(membership, { e164, app: app.id, line: ev.to ? normalizeAddress(ev.to) : null,
      state: "opted_in", source: "inbound_message", wording: ask, ref: rowId, at: joinAt }, key, null);
    if (!admitted) return "held";
    const turn = this.inboundTurn(), optedIn = await this.accounts.optedIn(app.id, e164);
    if (turn && optedIn) turn.consent = { state: "opted_in", scope: "app", app: app.id, at: joinAt };
    const stored = stepTextJoin(ageCheck, { type: "recordTextMembership", membershipActive: membership.state === "active" });
    if (stored.phase !== "AwaitingWelcome") return "joined";
    rt = this.runtimeForHome(app.id, homeCity ?? rt.city) ?? rt;
    const effectiveJoinAge = Math.min(age, check.effective ?? age);
    if (!await this.createMember(rt, membership, { age: effectiveJoinAge,
      recordedAge: Math.min(age, known.independent ?? age), firstName: name, homeCity,
      ...(effectiveJoinNeighborhood ? { neighborhood: effectiveJoinNeighborhood } : {}),
      ...(effectiveJoinZip ? { zip: effectiveJoinZip } : {}) })) return "held";
    if (hasSmsAttribution) {
      await this.recordJoinAttribution({
        app,
        personId: who.id,
        memberId: membership.memberId,
        isAdultVerified: effectiveJoinAge >= ADULT_AGE,
        attribution: { ...mergedSmsAttribution, entrySurface: "sms" },
        at: t,
      });
    }
    await this.convertExternalOnJoin(rt, e164, membership.memberId as MemberId, effectiveJoinAge);
    if (!optedIn) { await this.stopped(app, who.id, "app", undefined, e164); return "joined"; }
    const welcomed = stepTextJoin(stored, { type: "recordWelcome", hasOtherApp: others.length > 0, sharedNetwork, invited });
    if (welcomed.phase === "JoinedWithLookingFor") {
      // Persist explicit disabled domain rows so fresh pre-selection and waitlist signups never
      // trigger legacy `membership_fallback` (which synthesizes `friendship: true` when 0 rows exist
      // and would otherwise backfill `friendship` when the member later picks only `work` or `dating`).
      const existingExplicit = new Set(
        (await this.people.listMemberDomains(who.id))
          .filter(d => d.source !== "membership_fallback")
          .map(d => d.domain),
      );
      const seedDomains = defaultDomainsForBrand(app.id, effectiveJoinAge);
      const seedSource = waitlistCity ? "waitlist_city" : "looking_for_pending";
      for (const domain of seedDomains.length ? seedDomains : DOMAIN_IDS) {
        if (existingExplicit.has(domain)) continue;
        await this.people.setMemberDomain({ personId: who.id, domain, enabled: false, originBrand: app.id, source: seedSource, at: t });
      }
    }
    if (effectiveJoinAge < ADULT_AGE) {
      await this.people.disableMemberDomains(who.id, ["love", "career"], "age_lowered", t);
    }
    if (welcomed.phase !== "JoinedWithLookingFor") {
      for (const domain of defaultDomainsForBrand(app.id, effectiveJoinAge)) {
        await this.people.setMemberDomain({ personId: who.id, domain, enabled: true, originBrand: app.id, source: "onboarding", at: t });
      }
    }
    if (welcomed.phase === "JoinedWithLookingFor") {
      const waitlistBlocked = waitlistCity
        ? (effectiveJoinAge < ADULT_AGE || await this.people.minorSignalOpen(who.id) || await this.accounts.hasActiveSafetyHoldOrQuarantine(who.id))
        : false;
      if (waitlistCity && !waitlistBlocked) {
        const connectUrl = "https://ntwrk.party/connect";
        const draftAck = activeJoinDraft ? " — got your note." : "";
        const liveLaunchCities = CONVERSATION_CITIES.filter(city => this.anyLaneMatchingLive(city));
        const launchBit = formatWaitlistLaunchBit(liveLaunchCities);
        const waitlistMsg = `Hi ${name}, you’re in The Network${draftAck} — I've added ${waitlistCity} to our expansion waitlist (${launchBit}). Chat anytime about what you're into or your dealbreakers, or add context at ${connectUrl} — I'll ping you when ${waitlistCity} opens.`;
        await rt.unitOfWork(async n => {
          n.registerJoined(membership.memberId as MemberId);
          n.markOnboarded(membership.memberId as MemberId);
          rt.unit.inbound = { id: rowId, member_id: membership.memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(t) };
          (rt.unit.collectedPublicLinks ??= new Map()).set(`ask:${rowId}`, [connectUrl]);
          rt.system(membership.memberId, `ask:${rowId}`, waitlistMsg, "reply", "info");
        });
        await rt.scoped(tx => tx`insert into network.events (app_id, at, actor_type, actor_id, type, object_type, object_id, payload)
          values (${rt.app.id}, ${new Date(t)}, 'member', ${membership.memberId}, 'unmet_ask', 'member', ${membership.memberId}, ${{
            city: waitlistCity.toLowerCase(),
            category: "city_waitlist",
            topic: `City expansion: ${waitlistCity}`,
            reason: "non_launch_city",
          }}::jsonb)`).catch(() => {});
      } else if (waitlistCity) {
        const draftAck = activeJoinDraft ? " — got your note." : ".";
        const safeWaitlistMsg = `Hi ${name}, you’re in ${app.name}${draftAck} New introductions are paused here right now, though you can still chat anytime.`;
        await rt.unitOfWork(async n => {
          n.registerJoined(membership.memberId as MemberId);
          rt.unit.inbound = { id: rowId, member_id: membership.memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(t) };
          rt.system(membership.memberId, `ask:${rowId}`, safeWaitlistMsg, "reply", "info");
        });
      } else {
        const effectiveAge = Math.min(age, check.effective ?? age);
        const askText = lookingForAsk(effectiveAge);
        // Emit a single combined `ask:${rowId}` reply so /internal/turn-receipt binds
        // Blooio provider_message_ids (bindReplyParents requires replyCount === 1) and
        // real quote-replies to the service offer resolve cleanly via resolveThreadParent.
        const matchingLive = rt.matchingAllowed || (app.id === "ntwrk" && this.anyLaneMatchingLive(homeCity ?? rt.city));
        const draftAck = activeJoinDraft ? " — got your note." : ".";
        const greeting = matchingLive
          ? `Hi ${name}, you’re in ${app.name}${draftAck}`
          : `Hi ${name}, you’re in ${app.name}${draftAck} New introductions are paused here right now, though you can still chat anytime.`;
        await rt.unitOfWork(async n => {
          n.registerJoined(membership.memberId as MemberId);
          rt.unit.inbound = { id: rowId, member_id: membership.memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(t) };
          rt.system(membership.memberId, `ask:${rowId}`, `${greeting}\n\n${askText}`, "reply", "info");
        });
        await this.people.putPending({ phoneHash: key, kind: "looking_for", app: "ntwrk", name: null, age: null, at: t });
      }
    } else {
      await this.memberMessage(rt, membership.memberId, ev, rowId, undefined);
      if (welcomed.phase === "JoinedWithShare") {
        await rt.unitOfWork(() => { rt.system(membership.memberId, `link:${rowId}`, c.linkNotice, "reply", "info"); });
        await this.people.putPending({ phoneHash: key, kind: "share", app: app.id, name: null, age: null, at: t });
      }
    }
    if (activeJoinDraft) {
      await this.learnJoinProfile(rt, who.id, e164, membership, {
        allowOnboardingReply: welcomed.phase !== "JoinedWithLookingFor",
      });
    }
    return "joined";
  }

  /**
   * The answer to "what are you looking for?": a membership in each app they named, each with the
   * app's own join age check (18+ under the default v1 launch policy NETWORK_ALLOW_MINORS=0; 13+
   * friendship-only if NETWORK_ALLOW_MINORS=1 is explicitly set), its own opt-in and its own member.
   * The Network confirms in one text. Apps the age check refuses are left out without saying why.
   */
  private async enroll(rt: NetworkRuntime, memberId: MemberId, e164: string, wants: AppId[], ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string): Promise<InboundOutcome> {
    const key = this.phoneKey(e164), t = this.clock.now();
    const person = await this.accounts.personFor(e164);
    const ntwrk = person && (await this.people.getMembership(person.id, "ntwrk"));
    const joined: AppInfo[] = [];
    const turn = this.inboundTurn(), own = turn && { app: turn.app, memberId: turn.memberId };
    const banned = !!person && !!ntwrk && await this.accounts.banned(e164, person);
    let allowConnect = false;
    if (networkEnrollmentAllowed(!!person, !!ntwrk, banned) && person && ntwrk) {
      const ntwrkHomeCity = homeCityOf(ntwrk.profile.homeCity);
      const ntwrkWaitlistCity = !ntwrkHomeCity && typeof ntwrk.profile.waitlistCity === "string" && ntwrk.profile.waitlistCity.trim()
        ? ntwrk.profile.waitlistCity.trim()
        : undefined;
      const { effective: lowest, independent } = await this.accounts.knownAges(e164, person);
      allowConnect = canBeMatched(lowest);
      const asked = lookingForAsk(lowest);
      const ntwrkNeighborhood = typeof ntwrk.profile.neighborhood === "string" && ntwrk.profile.neighborhood.trim() ? ntwrk.profile.neighborhood.trim() : undefined;
      const ntwrkZip = typeof ntwrk.profile.zip === "string" && ntwrk.profile.zip.trim() ? ntwrk.profile.zip.trim() : undefined;
      for (const id of ntwrkWaitlistCity ? [] : wants.filter(a => otherAppAllowed(a, canBeMatched(lowest)))) {
        const app = this.apps[id], homeCity = homeCityOf(ntwrk.profile.homeCity), art = this.runtimeForHome(id, homeCity ?? this.runtimeFor(id)!.city)!;
        const existing = await this.people.getMembership(person.id, id);
        const existingMember = !!existing && existing.state !== "removed" && existing.state !== "invited";
        const enrollment = otherAppEnrollment(existingMember, !existingMember && lowest !== undefined && joinAgeCheck(lowest, lowest, app).ok);
        if (enrollment === "KeepOtherApp") { joined.push(app); continue; }
        if (enrollment !== "CreateOtherApp" || lowest === undefined) continue;
        const m: Membership = {
          app: id, personId: person.id, memberId: existing?.state === "invited" ? existing.memberId : `${id}_${randomUUID()}`,
          state: app.joinMode === "waitlist" ? "onboarding" : "active", review: null, firstName: ntwrk.firstName,
          profile: {
            ...(homeCity ? { homeCity } : {}),
            ...(ntwrkNeighborhood ? { neighborhood: ntwrkNeighborhood } : {}),
            ...(ntwrkZip ? { zip: ntwrkZip } : {}),
          },
          joinedAt: t, leftAt: null,
        };
        const admitted = await this.people.admitMembership(m, { e164, app: id, state: "opted_in", source: "looking_for",
          wording: asked, ref: `${rowId}:${id}`, at: this.consentAt(ev) }, key, null);
        if (!admitted || (m.state === "active" && !await this.createMember(art, m, { age: lowest, recordedAge: independent ?? null, firstName: ntwrk.firstName ?? "there", homeCity, ...(ntwrkNeighborhood ? { neighborhood: ntwrkNeighborhood } : {}), ...(ntwrkZip ? { zip: ntwrkZip } : {}) }))) continue;
        if (m.state === "active") {
          await syncSharedProfileToTarget(this.unifiedProfileDeps(), person.id, {
            app: id,
            memberId: m.memberId,
            runtime: art,
            age: lowest,
          }).catch(() => {});
          await this.convertExternalOnJoin(art, e164, m.memberId as MemberId, lowest);
        }
        if (m.state === "active") {
          await art.unitOfWork(n => { if (n.registerJoined(m.memberId as MemberId)) n.markOnboarded(m.memberId as MemberId); })
            .catch(e => this.log(`[enroll] child welcome deferred (${art.id}): ${(e as Error).message}`));
        }
        joined.push(app);
      }
      const joinedDomains = joined.map(a => APP_TO_DOMAIN[a.id]).filter((d): d is DomainId => d !== null);
      if (joinedDomains.length) {
        const held = (await this.accounts.held(e164)) || person.deletedAt !== null || (await this.accounts.hasActiveSafetyHoldOrQuarantine(person.id));
        await this.accounts.updateDomains({
          personId: person.id,
          e164,
          enable: joinedDomains,
          originBrand: "ntwrk",
          source: "looking_for",
          banned,
          held,
        });
      }
    }
    if (turn && own) { turn.app = own.app; turn.memberId = own.memberId; }
    await this.people.deletePending(key, "looking_for");
    return rt.unitOfWork(async n => {
      rt.unit.inbound = { id: rowId, member_id: memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(t) };
      if (joined.length && allowConnect) {
        n.markInterviewAsked(memberId);
        (rt.unit.collectedPublicLinks ??= new Map()).set(`sys:${rowId}`, ["https://ntwrk.party/connect"]);
      }
      rt.system(memberId, `sys:${rowId}`, joined.length ? enrolledText(joined, allowConnect) : "I didn't add a new lane. Everything stays private here — text me anytime about what you're into or local ideas.", "reply", "info");
      return "handled" as const;
    });
  }

  private async personHasRuntimeHold(personId: string): Promise<boolean> {
    const memberships = await this.people.memberships(personId);
    for (const m of memberships) {
      if (m.state === "removed") continue;
      const rt = await this.runtimeOfMember(m.app, m.memberId);
      if (rt && await rt.readState(n => n.trust.level(m.memberId as MemberId) === "hold")) return true;
    }
    return false;
  }

  private async provisionBackingMembership(params: {
    membership: Membership;
    personId: string;
    e164: string;
    consentSource: string;
    consentAt: number;
    consentRef?: string;
    age: number;
    recordedAge: number | null;
    firstName: string;
    homeCity?: City;
  }): Promise<void> {
    const { membership, personId, e164, consentSource, consentAt, consentRef, age, recordedAge, firstName, homeCity } = params;
    await this.accounts.recordConsent({
      e164,
      app: membership.app,
      state: "opted_in",
      source: consentSource,
      wording: this.apps[membership.app].consent.text,
      wordingVersion: this.apps[membership.app].consent.version,
      ...(consentRef ? { ref: `${consentRef}:${membership.app}` } : {}),
      at: consentAt,
    }, personId);
    const targetRt = this.runtimeForHome(membership.app, homeCity ?? this.runtimeFor(membership.app)?.city ?? "")
      ?? this.runtimeFor(membership.app);
    if (!targetRt) return;
    const existingRows = await targetRt.scoped(tx => tx`select id from network.members where app_id = ${membership.app} and id = ${membership.memberId}`);
    if (existingRows.length === 0) {
      await this.createMember(targetRt, membership, {
        age,
        recordedAge,
        firstName,
        homeCity,
      });
      await this.convertExternalOnJoin(targetRt, e164, membership.memberId as MemberId, age);
    } else {
      await targetRt.scoped(async tx => {
        await tx`update network.members set account_status = 'active', opted_out = false,
          participation_state = case when participation_state = 'paused' then 'normal' else participation_state end,
          participation_window = case when participation_window->>'state' = 'paused' then null else participation_window end
          where app_id = ${membership.app} and id = ${membership.memberId}`;
      });
    }
    await syncSharedProfileToTarget(this.unifiedProfileDeps(), personId, {
      app: membership.app,
      memberId: membership.memberId,
      runtime: targetRt,
      age,
    });
    await targetRt.unitOfWork(n => { if (n.registerJoined(membership.memberId as MemberId)) n.markOnboarded(membership.memberId as MemberId); });
  }

  private async pauseBackingMembership(membership: Membership, at: number): Promise<void> {
    const targetRt = (await this.runtimeOfMember(membership.app, membership.memberId)) ?? this.runtimeFor(membership.app);
    if (!targetRt) return;
    await targetRt.scoped(async tx => {
      const paused = await tx`update network.members set participation_state = 'paused'
        where app_id = ${membership.app} and id = ${membership.memberId} and participation_state is distinct from 'paused' returning id`;
      if (!paused.length) return;
      await tx`insert into network.events(app_id, at, actor_type, actor_id, type, object_type, object_id, payload)
        values (${membership.app}, ${new Date(at)}, 'member', ${membership.memberId}, 'member_state_requested', 'member', ${membership.memberId}, ${{ state: "paused", from: null, until: null, source: "domain_disable" }}::jsonb)`;
    });
  }

  async memberDomains(personId: string, e164: string): Promise<{ enabledDomains: DomainId[]; availableDomains: DomainId[]; workModes?: MemberWorkModes }> {
    return this.accounts.memberDomains(personId, e164);
  }

  async manageMemberDomains(params: {
    personId: string;
    e164: string;
    originBrand: AppId;
    source: "api" | "mcp" | "sms_command" | "onboarding";
    enable?: readonly DomainId[];
    disable?: readonly DomainId[];
    workModes?: Partial<MemberWorkModes>;
    consentAt?: number;
    consentRef?: string;
  }): Promise<UpdateMemberDomainsResult> {
    const { personId, e164, originBrand, source, enable, disable, workModes } = params;
    return this.people.withLock(`join:${e164}`, async () => {
      const t = this.clock.now();
      const person = await this.people.getPerson(personId);
      const banned = await this.accounts.banned(e164, person);
      const phoneHeld = await this.accounts.held(e164);
      const safetyHeld = await this.accounts.hasActiveSafetyHoldOrQuarantine(personId);
      const minorSignal = await this.people.minorSignalOpen(personId);
      const suppressed = await this.people.isSuppressed(this.phoneKey(e164));
      const held = !person || person.deletedAt !== null || phoneHeld || safetyHeld || suppressed;
      const { effective: lowest, independent } = await this.accounts.knownAges(e164, person);
      // Firewall: copy only firstName and homeCity when provisioning a new backing lane; never love photos/ratings/bio.
      const existingMemberships = await this.people.memberships(personId);
      const firstName = existingMemberships.find(m => m.state !== "removed" && m.firstName)?.firstName ?? "there";
      const homeCity = existingMemberships.map(m => homeCityOf(m.profile.homeCity)).find(Boolean);
      const turn = this.inboundTurn(), own = turn && { app: turn.app, memberId: turn.memberId };
      try {
        return await this.accounts.updateDomains({
          personId,
          e164,
          enable,
          disable,
          ...(workModes ? { workModes } : {}),
          originBrand,
          source,
          age: lowest,
          minorSignal,
          banned,
          held,
          suppressed,
          onProvisionMembership: async membership => {
            await this.provisionBackingMembership({
              membership,
              personId,
              e164,
              consentSource: source === "sms_command" ? "sms_domain_enable" : `${source}_domain_enable`,
              consentAt: params.consentAt ?? t,
              consentRef: params.consentRef,
              age: lowest ?? ADULT_AGE,
              recordedAge: independent ?? null,
              firstName,
              homeCity,
            });
          },
          onDisableMembership: async membership => {
            await this.pauseBackingMembership(membership, t);
          },
        });
      } finally {
        if (turn && own) { turn.app = own.app; turn.memberId = own.memberId; }
      }
    });
  }

  private async handleDomainCommand(
    rt: NetworkRuntime,
    app: AppInfo,
    memberId: MemberId,
    e164: string,
    cmd: DomainCommand,
    ev: Extract<ChannelEvent, { kind: "message" }>,
    rowId: string,
  ): Promise<InboundOutcome | undefined> {
    const person = await this.accounts.personFor(e164);
    if (!person) return undefined;
    if (await this.people.isSuppressed(this.phoneKey(e164)) || !(await this.accounts.optedIn(app.id, e164))) return undefined;
    const { effective: lowest } = await this.accounts.knownAges(e164, person);
    const formatList = (domains: readonly DomainId[]) => (domains.length ? domains.map(d => DOMAIN_LABELS[d]).join(", ") : "none");
    let body: string;

    if (cmd.action === "list") {
      const { enabledDomains, availableDomains } = await this.memberDomains(person.id, e164);
      const addable = availableDomains.filter(d => !enabledDomains.includes(d));
      const enabledText = formatList(enabledDomains);
      if (addable.length) {
        const example = addable[0] === "career" ? "work" : addable[0] === "friendship" ? "friends" : "dating";
        body = `Active lanes: ${enabledText}. You can also add: ${formatList(addable)} (reply "turn on ${example}").`;
      } else if (!canBeMatched(lowest)) {
        body = `Active lanes: ${enabledText}. Friendship is the only lane available while you're under 18.`;
      } else {
        body = `Active lanes: ${enabledText}. All available lanes are active.`;
      }
    } else if (cmd.action === "enable") {
      const prevDomains = await this.people.listMemberDomains(person.id);
      const prevDisabledSet = new Set(prevDomains.filter(d => !d.enabled).map(d => d.domain));
      const res = await this.manageMemberDomains({
        personId: person.id,
        e164,
        originBrand: app.id,
        source: "sms_command",
        enable: cmd.domains,
        consentAt: this.consentAt(ev),
        consentRef: rowId,
      });
      const minorBlocked = res.blocked.filter(b => b.reason === "minor_restricted" || b.reason === "under_13");
      const holdBlocked = res.blocked.filter(b => b.reason === "banned" || b.reason === "held");
      const activeText = formatList(res.enabledDomains);
      if (res.applied.enabled.length && !minorBlocked.length) {
        const backOn = res.applied.enabled.some(d => prevDisabledSet.has(d));
        const verb = res.applied.enabled.length === 1
          ? (backOn ? "is back on" : "is on")
          : (backOn ? "are back on" : "are on");
        body = `${formatList(res.applied.enabled)} ${verb}. Active lanes: ${activeText}.`;
      } else if (res.applied.enabled.length && minorBlocked.length) {
        body = `Turned on ${formatList(res.applied.enabled)}. Since you're under 18, ${minorBlocked.map(b => DOMAIN_LABELS[b.domain].toLowerCase()).join(" and ")} matching isn't available—only friendship introductions are available for teens. Active lanes: ${activeText}.`;
      } else if (minorBlocked.length) {
        body = `Since you're under 18, only friendship introductions are available right now—I can't turn on ${minorBlocked.map(b => DOMAIN_LABELS[b.domain].toLowerCase()).join(" or ")} matching. Active lanes: ${activeText}.`;
      } else if (holdBlocked.length) {
        body = "Your account is under review, so I can't update your active lanes right now.";
      } else {
        body = `Active lanes: ${activeText}.`;
      }
    } else {
      const res = await this.manageMemberDomains({
        personId: person.id,
        e164,
        originBrand: app.id,
        source: "sms_command",
        disable: cmd.domains,
      });
      if (res.blocked.length) {
        body = "Your account is under review, so I can't update your active lanes right now.";
      } else {
        const activeText = formatList(res.enabledDomains);
        body = res.enabledDomains.length
          ? `Turned off ${formatList(res.applied.disabled)}. Active lanes: ${activeText}.`
          : `Turned off ${formatList(res.applied.disabled)}. You have no active lanes right now. Reply "turn on friends" anytime to turn one back on.`;
      }
    }

    return rt.unitOfWork(async () => {
      rt.unit.inbound = { id: rowId, member_id: memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(this.clock.now()) };
      rt.guardedSystemReply(memberId, `sys:${rowId}`, body, "domain_update");
      return "handled" as const;
    });
  }

  private async share(rt: NetworkRuntime, app: AppInfo, memberId: MemberId, e164: string, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string): Promise<InboundOutcome> {
    const person = await this.accounts.personFor(e164);
    if (person) {
      for (const m of await this.people.memberships(person.id)) {
        if (m.app !== app.id && m.state !== "removed" && m.state !== "invited") await this.accounts.share(app, { e164, personId: person.id }, m.app, ["interests"]);
      }
      await applyBaseProfileGrants({ people: this.people, banned: () => this.accounts.banned(e164, person), runtimeFor: a => this.runtimeFor(a), now: this.clock.now() },
        person.id, { app: app.id, memberId, runtime: rt });
    }
    const done = await this.shareReply(rt, memberId, ev, rowId, this.copyOf(app).shareDone);
    await this.people.deletePending(this.phoneKey(e164), "share", app.id);
    return done;
  }

  private async unshare(rt: NetworkRuntime, app: AppInfo, memberId: MemberId, e164: string, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string): Promise<InboundOutcome> {
    const person = await this.accounts.personFor(e164);
    if (person) {
      const at = this.clock.now();
      await this.people.withLock(`profile-share:${person.id}`, async () => {
        for (const grant of await this.people.shareGrants(person.id)) {
          if (unshareRevokesGrant(grant.revokedAt !== null, grant.fromApp === app.id, grant.toApp === app.id)) await this.people.putShareGrant({ ...grant, revokedAt: at });
        }
      });
    }
    return this.shareReply(rt, memberId, ev, rowId, this.copyOf(app).unshareDone);
  }

  private shareReply(rt: NetworkRuntime, memberId: MemberId, ev: Extract<ChannelEvent, { kind: "message" }>, rowId: string, body: string): Promise<InboundOutcome> {
    return rt.unitOfWork(async () => {
      rt.unit.inbound = { id: rowId, member_id: memberId, direction: "inbound", channel: ev.transport === "sms" ? "sms" : "imessage", body: ev.text, status: "received", type: null, opportunity_id: null, proactive: false, system: false, ts: new Date(this.clock.now()) };
      rt.system(memberId, `sys:${rowId}`, body, "reply", "info");
      return "handled" as const;
    });
  }

  // ------------------------------------------------------------------ staff
  /** A staff action: an audit row first (no row, no action), the action in a unit of work, then a result row. */
  private async staffAction(rt: NetworkRuntime, user: StaffUser, action: string, target: { type: NonNullable<AuditEntry["targetType"]>; id: string }, detail: Row, fn: (n: NetworkRuntime["net"]) => ActionResult): Promise<ActionResult> {
    const base = { actor: user.id, roles: user.roles, action, targetType: target.type, targetId: target.id, mode: "real" as const, app: rt.app.id };
    await this.audit.write({ ...base, at: this.clock.now(), ok: true, detail: { ...detail, network: rt.id, phase: "requested" } });
    const calendar = action === "review" && target.type === "opportunity" && (detail.decision === "approve" || detail.decision === "edit")
      ? { kind: "review" as const, opportunityId: target.id } : undefined;
    const r = calendar ? await rt.reviewUnitOfWork(fn, calendar) : await rt.unitOfWork(fn);
    await this.audit.write({ ...base, at: this.clock.now(), ok: r.ok, detail: { ...detail, network: rt.id, phase: "result", ...(r.ok ? {} : { reason: r.reason }) } })
      .catch(e => this.log(`[audit] result row failed: ${(e as Error).message}`));
    return r;
  }

  /** The review queue of a network (default The Network), oldest first, from the newest stored state. */
  async reviewQueue(rt = this.main) {
    const items = await rt.reviewQueue();
    const held = items.filter(item => item.exception).map(item => item.oppId);
    const rows = held.length ? await rt.scoped(tx => tx`select opportunity_id, revision, reason, verdict, base_packet_hash, explanation
      from network.review_judgments where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = any(${tx.array(held, "TEXT")}) and status = 'decided'
      order by decided_at desc`) as { opportunity_id: string; revision: number; reason: string; verdict: string; base_packet_hash: string; explanation: string | null }[] : [];
    const explanationOf = (oppId: string, exception: NonNullable<(typeof items)[number]["exception"]>, judged: (typeof items)[number]["judged"]) => {
      const hash = judged?.revision === exception.revision ? judged.basePacketHash : undefined;
      return rows.find(r => r.opportunity_id === oppId && r.revision === exception.revision && r.reason === exception.reason && r.verdict !== "approve"
        && (hash === undefined || r.base_packet_hash === hash))?.explanation || null;
    };
    return Promise.all(items.map(async ({ judged, ...item }) => {
      const exception = item.exception
        ? { verdict: item.exception.verdict, reason: item.exception.reason, rubric: item.exception.rubric, at: item.exception.at, revision: item.exception.revision,
          explanation: explanationOf(item.oppId, item.exception, judged) }
        : undefined;
      const teen = item.teen ? { members: await Promise.all(item.teen.members.map(async m => ({ ...m, ...await this.teenAccountFacts(rt, m.memberId) }))) } : undefined;
      return { ...item, ...(exception ? { exception } : {}), ...(teen ? { teen } : {}) };
    }));
  }

  async reviewJudged(rt: NetworkRuntime, since: number) {
    const rows = await rt.scoped(tx => tx`select j.opportunity_id, j.revision, j.verdict, j.reason, j.rubric, j.decided_at, j.model, j.prompt_version,
        r.approver, r.decision, o.state
      from network.review_judgments j
      left join network.review_items r on r.app_id = j.app_id and r.opportunity_id = j.opportunity_id
      left join network.opportunities o on o.app_id = j.app_id and o.id = j.opportunity_id
      where j.app_id = ${rt.app.id} and j.network_id = ${rt.id} and j.status = 'decided' and j.decided_at >= ${new Date(since)}
      order by j.decided_at desc, j.opportunity_id, j.revision limit 200`) as Row[];
    return rows.map(r => ({ oppId: r.opportunity_id as string, revision: Number(r.revision), verdict: r.verdict as string, reason: r.reason as string, rubric: r.rubric as string,
      decidedAt: new Date(r.decided_at as string).getTime(), model: (r.model as string | null) ?? null, promptVersion: r.prompt_version as string,
      approver: (r.approver as string | null) ?? null, decision: (r.decision as string | null) ?? null, stage: (r.state as string | null) ?? null }));
  }

  async reviewJudgment(rt: NetworkRuntime, oppId: string, revision: number) {
    const rows = await rt.scoped(tx => tx`select verdict, reason, rubric, decided_at, model, prompt_version, explanation, packet, packet_hash
      from network.review_judgments where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${oppId} and revision = ${revision} and status = 'decided'
      order by decided_at desc, packet_hash`) as Row[];
    return rows.map(r => ({ oppId, revision, verdict: r.verdict as string, reason: r.reason as string, rubric: r.rubric as string,
      decidedAt: new Date(r.decided_at as string).getTime(), model: (r.model as string | null) ?? null, promptVersion: r.prompt_version as string,
      explanation: (r.explanation as string | null) ?? "", packet: r.packet, packetHash: r.packet_hash as string }));
  }

  private async teenAccountFacts(rt: NetworkRuntime, memberId: MemberId): Promise<TeenAgeFacts> {
    const e164 = rt.addressOf(memberId);
    const person = e164 ? await this.accounts.personFor(e164) : undefined;
    const facts = person ? await this.accounts.teenAgeFacts(person.id) : undefined;
    return { apps: facts?.apps ?? [], accountDays: facts?.accountDays ?? 0, lineType: facts?.lineType ?? null, firstReadingExact: facts?.firstReadingExact === true };
  }

  review(user: StaffUser, oppId: string, decision: ReviewDecision, o: Omit<ReviewOptions, "reviewer">, rt = this.main) {
    const secondsSpent = typeof o.secondsSpent === "number" && Number.isFinite(o.secondsSpent) ? Math.min(Math.max(0, o.secondsSpent), MAX_REVIEW_SECONDS) : undefined;
    const opts: ReviewOptions = { ...o, secondsSpent, reviewer: user.id };
    const detail = { decision, reason: o.reason ?? null, revision: o.revision ?? null, ...(o.swapOut ? { swapOut: o.swapOut } : {}), ...(o.explanations || o.objective ? { edited: [...Object.keys(o.explanations ?? {}).map(k => `explanation:${k}`), ...(o.objective !== undefined ? ["objective"] : [])] } : {}) };
    return this.staffAction(rt, user, "review", { type: "opportunity", id: oppId }, detail, n => n.decide(oppId, decision, opts));
  }

  stopReview(user: StaffUser, oppId: string, revision: number, rt = this.main) {
    return this.staffAction(rt, user, "review_stop", { type: "opportunity", id: oppId }, { revision }, n => n.stopApproved(oppId, user.id, revision));
  }

  private async syncAutoSafetyQuarantine(rt: NetworkRuntime, actorMemberId: MemberId): Promise<void> {
    const URGENT_KINDS = new Set(["harassment", "unsafe", "scam", "minor", "older_than_stated"]);
    const flagged = await rt.readPending("quarantine", async n => {
      const quarantines: { memberId: MemberId; reason: string; ref: string | null }[] = [];
      const selfPromos: { subjectId: MemberId; reporterId: MemberId }[] = [];
      const actorHeld = n.trust.level(actorMemberId) === "hold";
      if (actorHeld) {
        quarantines.push({ memberId: actorMemberId, reason: "auto_trust_hold", ref: null });
      }
      for (const rep of n.safetyReports()) {
        if (rep.status !== "open" || rep.reporterId !== actorMemberId) continue;
        if (rep.kind === "self_promotion") {
          selfPromos.push({ subjectId: rep.subjectId, reporterId: rep.reporterId });
          continue;
        }
        const met = rep.opportunityId !== undefined || rep.source === "check_in";
        if (!actorHeld && URGENT_KINDS.has(rep.kind) && met) {
          quarantines.push({ memberId: rep.subjectId, reason: `urgent_report:${rep.kind}`, ref: rep.id });
        }
      }
      const at = this.clock.now();
      if (quarantines.length) await rt.scoped(async tx => {
        if (!await rt.stateCurrent(tx)) return;
        const ids = quarantines.map(item => item.memberId);
        const rows = await tx<{ id: string; person_id: string }[]>`select id, person_id from network.members
          where app_id = ${rt.app.id} and id in ${tx(ids)} and person_id is not null`;
        const people = new Map(rows.map(r => [r.id, r.person_id]));
        const accounts = this.accountsFor(tx);
        for (const item of quarantines) {
          const pid = people.get(item.memberId);
          if (pid) await accounts.recordSafetyQuarantine(pid, item.reason, rt.app.id, item.ref, at);
        }
      });
      return { selfPromos, at };
    });
    if (!flagged) return;
    for (const sp of flagged.selfPromos) {
      const subjectPid = await this.personOfMember(rt, sp.subjectId);
      if (!subjectPid) continue;
      const hashes = await this.people.phoneHashesOf(subjectPid);
      const subjectPhoneHash = hashes[0];
      if (!subjectPhoneHash) continue;
      const reporterHash = this.accounts.phoneHash(`member:${sp.reporterId}`);
      await this.accounts.recordBoundarySignal({
        subjectPersonId: subjectPid,
        subjectPhoneHash,
        reporterHash,
        appId: rt.app.id,
        kind: "self_promotion",
        at: flagged.at,
      });
    }
  }

  /** Inspect a member's effective reliability status and 30-day rolling strike decay schedule. */
  async memberReliabilityStatus(rt: NetworkRuntime, memberId: MemberId): Promise<ReliabilityRecoveryInfo | undefined> {
    const targetRt = await this.runtimeOfMember(rt.app.id, memberId) ?? rt;
    const personId = await this.personOfMember(targetRt, memberId);
    const saved = personId ? await this.accounts.getMemberReliability(personId) : undefined;
    const stored = saved ? {
      noShows: 0,
      completedSinceLastNoShow: saved.cleanStreak,
      strikes: saved.strikes,
      lateCancels4h: saved.lateCancels4h,
      lateCancels24h: saved.lateCancels24h,
      rescheduleChurn: saved.rescheduleChurn,
      resolved90d: saved.resolved90d,
      completed90d: saved.completed90d,
      provisionalNoShow: saved.provisionalNoShow,
      updatedAt: saved.updatedAt,
      lastStrikeAt: saved.updatedAt,
    } : undefined;
    const fromNet = await targetRt.readState(n => n.reliabilityStatus(memberId, stored));
    if (fromNet) return fromNet;
    if (!stored) return undefined;
    return reliabilityRecoveryInfo(stored, this.clock.now());
  }

  /**
   * Staff action: clear or reduce a member's reliability strikes (e.g. after confirming a mistaken no-show dispute).
   * Updates both the shared `platform.member_reliability` ledger and in-memory Network state immediately.
   */
  async clearMemberReliability(
    user: StaffUser,
    rt: NetworkRuntime,
    memberId: MemberId,
    opts: { note: string; mode?: "clear_all" | "reverse_no_show" | "reduce_strikes"; reduceBy?: number; notifyMember?: boolean },
  ): Promise<{ ok: true; memberId: MemberId; before: ReliabilityRecoveryInfo; after: ReliabilityRecoveryInfo } | { ok: false; reason: string }> {
    const targetRt = await this.runtimeOfMember(rt.app.id, memberId) ?? rt;
    const mode = opts.mode ?? "clear_all";
    const now = this.clock.now();
    await this.audit.write({
      at: now,
      actor: user.id,
      roles: user.roles,
      action: "clear_reliability",
      targetType: "member",
      targetId: memberId,
      mode: "real",
      ok: true,
      app: targetRt.app.id,
      reason: opts.note,
      detail: { mode, ...(opts.reduceBy !== undefined ? { reduceBy: opts.reduceBy } : {}), phase: "requested" },
    });
    const personId = await this.personOfMember(targetRt, memberId);
    const saved = personId ? await this.accounts.getMemberReliability(personId) : undefined;
    const beforeStored = saved ? {
      noShows: 0,
      completedSinceLastNoShow: saved.cleanStreak,
      strikes: saved.strikes,
      lateCancels4h: saved.lateCancels4h,
      lateCancels24h: saved.lateCancels24h,
      rescheduleChurn: saved.rescheduleChurn,
      resolved90d: saved.resolved90d,
      completed90d: saved.completed90d,
      provisionalNoShow: saved.provisionalNoShow,
      updatedAt: saved.updatedAt,
      lastStrikeAt: saved.updatedAt,
    } : undefined;
    const netResult = await targetRt.unitOfWork(n => n.clearReliability(memberId, {
      mode,
      ...(opts.reduceBy !== undefined ? { reduceBy: opts.reduceBy } : {}),
      actor: user.id,
      note: opts.note,
      notifyMember: opts.notifyMember,
    }));
    if (!netResult.ok) {
      await this.audit.write({
        at: now,
        actor: user.id,
        roles: user.roles,
        action: "clear_reliability",
        targetType: "member",
        targetId: memberId,
        mode: "real",
        ok: false,
        app: targetRt.app.id,
        reason: opts.note,
        detail: { mode, phase: "result", error: netResult.reason },
      }).catch(() => {});
      return netResult;
    }
    if (personId && saved) {
      const next = mode === "clear_all"
        ? recordReliabilityChange(beforeStored!, "staff_clear", now)
        : mode === "reverse_no_show"
          ? recordReliabilityChange(beforeStored!, "reverse_confirmed_no_show", now)
          : {
            ...beforeStored!,
            strikes: Math.max(0, (beforeStored!.strikes ?? 0) - Math.max(1, Math.floor(opts.reduceBy ?? 1))),
            provisionalNoShow: false,
            updatedAt: now,
          };
      await this.accounts.upsertMemberReliability({
        personId,
        phoneHash: saved.phoneHash,
        strikes: next.strikes ?? 0,
        lateCancels4h: next.lateCancels4h ?? 0,
        lateCancels24h: next.lateCancels24h ?? 0,
        rescheduleChurn: next.rescheduleChurn ?? 0,
        cleanStreak: next.completedSinceLastNoShow,
        resolved90d: next.resolved90d ?? 0,
        completed90d: next.completed90d ?? 0,
        provisionalNoShow: next.provisionalNoShow === true,
        at: next.strikes ? (saved.updatedAt ?? now) : now,
      });
    }
    const afterInfo = (await this.memberReliabilityStatus(targetRt, memberId)) ?? netResult.after;
    await this.audit.write({
      at: now,
      actor: user.id,
      roles: user.roles,
      action: "clear_reliability",
      targetType: "member",
      targetId: memberId,
      mode: "real",
      ok: true,
      app: targetRt.app.id,
      reason: opts.note,
      detail: { mode, phase: "result", beforeStrikes: netResult.before.effectiveStrikes, afterStrikes: afterInfo.effectiveStrikes },
    }).catch(() => {});
    return { ok: true, memberId, before: netResult.before, after: afterInfo };
  }

  async liftHold(user: StaffUser, memberId: MemberId, note?: string, rt = this.main) {
    rt = await this.runtimeOfMember(rt.app.id, memberId) ?? rt;
    const everywhere = crossAppSafety(user);
    return this.audited(rt, user, { type: "member", id: memberId }, { safety: "lift_hold" }, async () => {
      try {
        return await rt.unitOfWork(async n => {
          const personId = await this.personOfMember(rt, memberId);
          if (!personId) return n.liftHold(memberId, user.id, note);
          const expected = await rt.scoped(tx => currentStaffHold(tx, rt.app.id, personId));
          if (!durableStaffHoldLiftAllowed(expected.global !== null, everywhere)) return { ok: false, reason: "needs_safety_everywhere" };
          const result = n.liftHold(memberId, user.id, note, expected.local !== null || expected.global !== null);
          if (result.ok) {
            rt.unit.memberCommand = tx => liftStaffHold(tx, rt.app.id, memberId, personId, expected, everywhere, this.clock.now());
          }
          return result;
        });
      } catch (error) {
        if (error instanceof StaffHoldStateChanged) return { ok: false, reason: "hold_changed" };
        throw error;
      }
    });
  }

  closeCase(user: StaffUser, caseId: string, note?: string, rt = this.main) {
    return this.staffAction(rt, user, "safety", { type: "case", id: caseId }, { safety: "close_case" }, n => n.closeCase(caseId, user.id, note));
  }

  /**
   * A staff invite: an 'invited' membership on this app, then one invitation text (dry-run unless the
   * live flags are set). The person's reply with name and age is the join. Refused for a number that
   * deleted everything or is on hold, and for someone who is already a member.
   */
  async invite(user: StaffUser, rt: NetworkRuntime, e164: string): Promise<ActionResult> {
    const key = this.phoneKey(e164);
    const target = { type: "member" as const, id: key.slice(0, 16) };
    await this.audit.write({ actor: user.id, roles: user.roles, action: "invite", targetType: target.type, targetId: target.id, mode: "real", app: rt.app.id, at: this.clock.now(), ok: true, detail: { network: rt.id, phase: "requested" } });
    const m = await this.accounts.invite(rt.app, e164);
    const r: ActionResult = !m ? { ok: false, reason: "not_invitable" } : m.state !== "invited" ? { ok: false, reason: "already_member" } : { ok: true };
    if (r.ok) await this.direct(rt, e164, this.copyOf(rt.app).invited(rt.app.minJoinAge), `invite:${rt.app.id}:${key.slice(0, 16)}:${this.clock.now()}`, "transactional");
    await this.audit.write({ actor: user.id, roles: user.roles, action: "invite", targetType: target.type, targetId: target.id, mode: "real", app: rt.app.id, at: this.clock.now(), ok: r.ok, detail: { network: rt.id, phase: "result", ...(r.ok ? {} : { reason: r.reason }) } })
      .catch(e => this.log(`[audit] result row failed: ${(e as Error).message}`));
    return r;
  }

  private async issueSeedInvitationBatch(req: Request, rt: NetworkRuntime, user: StaffUser): Promise<Response> {
    if (req.method !== "POST") return json({ok: false, error: "method_not_allowed"}, 405);
    const bytes = await readCapped(req, MAX_BODY_BYTES);
    if (bytes === "too_large") return json({ok: false, error: "payload_too_large"}, 413);
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes)); }
    catch { return json({ok: false, error: "invalid_seed_batch"}, 400); }
    const batch = seedInvitationBatch(payload);
    if (!batch) {
      return json({ok: false, error: "invalid_seed_batch"}, 400);
    }
    if (rt.app.joinMode === "waitlist") return json({ok: false, error: "seed_invitation_unavailable"}, 409);
    const issued = await rt.scoped(async tx => {
      const result = await this.seedInvitations.issue(tx, {app: rt.app.id, issuerId: user.id, ...batch});
      if (result.kind === "issued") {
        await auditSeedInvitationBatch(tx, rt.app.id, user, result.batchId, result.links.length, result.issuedAt);
      }
      return result;
    });
    if (issued.kind === "conflict") return json({ok: false, error: "seed_batch_conflict"}, 409);
    if (issued.kind === "unavailable") return json({ok: false, error: "seed_invitation_unavailable"}, 409);
    return json({ok: true, batchId: batch.requestId, replayed: issued.kind === "replayed",
      invitations: issued.links.map(({token, homeCity}) => ({link: memberInvitationLink(rt.app, token), city: homeCity, expiresAt: issued.expiresAt}))});
  }

  // ------------------------------------------------------------------ verification, photos, reports, holds and bans
  /** The person of a member of this app (network.members.person_id), if the member came through the platform. */
  async personOfMember(rt: NetworkRuntime, memberId: MemberId): Promise<string | undefined> {
    const [r] = await rt.scoped(tx => tx`select person_id from network.members where app_id = ${rt.app.id} and id = ${memberId}`);
    return (r?.person_id as string | null) ?? undefined;
  }

  private async verifiedAdult(personId: string, app: AppId, transaction?: SQL): Promise<boolean> {
    const people = transaction ? new PgPeopleStore(transaction) : this.people;
    const m = await people.getMembership(personId, app);
    const rt = this.runtimeFor(app);
    if (!m || !rt || !["active", "paused", "onboarding"].includes(m.state)) return false;
    const read = (tx: SQL) => tx`select a.age, (m.age is not null or a.birth_date is not null or a.signup_age_observed) as age_source,
        f.tags, f.valid_from from network.members m
      join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
      left join network.facets f on f.app_id = m.app_id and f.member_id = m.id and f.status <> 'rejected' and ${automatedFacetPredicate(tx, true)}
      and exists (select 1 from unnest(f.tags) t where t like 'verify:age:%') where m.app_id = ${app} and m.id = ${m.memberId} order by f.valid_from desc nulls last, f.id desc`;
    const rows = (transaction ? await read(transaction) : await rt.scoped(read)) as any[];
    if (!rows.length || !rows[0].age_source || !canBeMatched(rows[0].age)) return false;
    const last = rows.find(r => r.tags)?.tags as string[] | undefined;
    return !last?.includes("verify:age:fail");
  }

  /**
   * Delete the member's photo rating (the appearanceFacet row, and rows an older build wrote per photo):
   * on one app, or on every app of the person (an age under 18, a ban).
   */
  private async dropRatings(personId: string, app?: AppId) {
    for (const m of await this.people.memberships(personId)) {
      if (app && m.app !== app) continue;
      const rt = this.runtimeFor(m.app);
      if (!rt) continue;
      await rt.scoped(tx => tx`delete from network.facets where app_id = ${m.app} and member_id = ${m.memberId}
        and (id = ${`${m.memberId}:appearance`} or id = ${photoReadinessFacetId(m.memberId as MemberId)} or (source = 'photo_rater' and privacy_scope = 'agent_private'))`);
    }
  }

  /** Self-serve employer work-email domain verification: issue time-bounded 6-digit OTP via WorkEmailTransport. */
  async startEmployerEmailVerification(
    rt: NetworkRuntime,
    memberId: MemberId,
    input: { company: string; email: string; companyDomain?: string },
  ): Promise<EmployerVerifyStartResult | { ok: false; error: "adults_only" | "opt_in" | "not_ready" }> {
    if (!isCareerDomain(rt.app.id)) return { ok: false, error: "not_ready" };
    const why = await rt.readState(n => n.managerProblem(memberId));
    if (why) return { ok: false, error: why };
    const verifier = new EmployerEmailVerifier({
      hashKey: this.hashKey,
      now: () => this.clock.now(),
      transport: this.workEmailTransport,
    });
    return rt.scoped(tx => verifier.start(tx, {
      app: rt.app.id,
      memberId,
      company: input.company,
      email: input.email,
      ...(input.companyDomain ? { companyDomain: input.companyDomain } : {}),
    }));
  }

  /** Self-serve employer work-email domain verification: verify OTP and grant `career:verified`. */
  async confirmEmployerEmailVerification(
    rt: NetworkRuntime,
    memberId: MemberId,
    input: { email: string; code: string },
    personId?: string,
  ): Promise<EmployerVerifyConfirmResult | { ok: false; error: "adults_only" | "opt_in" | "not_ready" }> {
    if (!isCareerDomain(rt.app.id)) return { ok: false, error: "not_ready" };
    const why = await rt.readState(n => n.managerProblem(memberId));
    if (why) return { ok: false, error: why };
    const verifier = new EmployerEmailVerifier({
      hashKey: this.hashKey,
      now: () => this.clock.now(),
      transport: this.workEmailTransport,
    });
    const res = await rt.scoped(tx => verifier.confirm(tx, {
      app: rt.app.id,
      memberId,
      email: input.email,
      code: input.code,
    }));
    if (res.ok) {
      const now = this.clock.now();
      await this.audit.write({
        at: now,
        actor: memberId,
        roles: [],
        action: "self_verify_employer_email",
        targetType: "member",
        targetId: memberId,
        mode: "real",
        ok: true,
        app: rt.app.id,
        detail: { company: res.company, domain: res.domain, method: "work_email_otp" },
      }).catch(e => this.log(`[audit] employer self-verify audit failed: ${(e as Error).message}`));
      const targetPersonId = personId ?? await this.personOfMember(rt, memberId).catch(() => undefined);
      if (this.notify && targetPersonId) {
        await this.notify.add({
          personId: targetPersonId,
          app: rt.app.id,
          eventType: "employer_verified",
          subjectId: `employer_verified:${memberId}:${res.domain}`,
          urgency: "normal",
          summary: `Your hiring manager account for ${res.company} is verified. Active job postings can now be matched with candidates.`,
          expiresAt: now + 7 * DAY,
        }, now).catch(() => {});
      }
    }
    return res;
  }

  /**
   * The rater's score for the member: the engine's appearanceFacet (it throws for anyone who is not a
   * verified adult), stored agent_private. The love pack reads it from the snapshot inside matching only;
   * it is never shown to anyone and is not in the member's export.
   */
  private async writeRating(personId: string, app: AppId, s: AppearanceScore, subject: RatingSubject, selected: string[]):
    Promise<{ refused: PhotoRefusal } | { discard: () => Promise<void> }> {
    const rt = this.runtimeFor(app);
    if (!rt) return { refused: "not_member" };
    return rt.scoped(async tx => {
      // Inserts into platform.photos also lock their person through the foreign key.
      const [person] = await tx`select id from platform.people where id=${personId}::uuid and deleted_at is null for update`;
      if (!person) return { refused: "adults_only" };
      const refused = await this.photos.ratingSelectionRefusal(personId, app, selected, tx);
      if (refused) return { refused };
      const membership = await new PgPeopleStore(tx).getMembership(personId, app);
      if (!membership) return { refused: "not_member" };
      const at = this.clock.now();
      const f = appearanceFacet(membership.memberId as MemberId, subject, s, at);
      const [written] = await tx<{ write_version: string }[]>`insert into network.facets (app_id, id, member_id, kind, value, tags,
          privacy_scope, provenance, source, confidence, status, valid_from)
        values (${app}, ${f.id}, ${membership.memberId}, ${f.kind}, ${f.value}, ${tx.array([...f.tags], "TEXT")},
          'agent_private', 'inferred', 'photo_rater', ${f.confidence}, 'confirmed', ${new Date(at)})
        on conflict (id) do update set tags=excluded.tags, confidence=excluded.confidence, valid_from=excluded.valid_from
        returning xmin::text as write_version`;
      if (!written) throw new Error("Photo rating write did not return its version");
      // Cleanup is conditional on this tuple, even after another attempt deletes and recreates the facet.
      return { discard: () => rt.scoped(async db => {
        await db`delete from network.facets where app_id=${app} and id=${f.id} and xmin=${written.write_version}::xid`;
      }) };
    });
  }

  /**
   * Persist the private photo-readiness diagnostic (only `gate.*`/`aux.*` codes, zero aesthetic scores)
   * so readiness coaching can guide verified adults who uploaded blurry, dim, or group-only photos.
   */
  private async writePhotoReadiness(
    personId: string,
    app: AppId,
    diagnostic: PhotoReadinessDiagnostic,
    subject: RatingSubject,
    selected: string[],
  ): Promise<void> {
    const rt = this.runtimeFor(app);
    if (!rt) return;
    await rt.scoped(async tx => {
      const [person] = await tx`select id from platform.people where id=${personId}::uuid and deleted_at is null for update`;
      if (!person) return;
      const refused = await this.photos.ratingSelectionRefusal(personId, app, selected, tx);
      if (refused) return;
      const membership = await new PgPeopleStore(tx).getMembership(personId, app);
      if (!membership) return;
      const at = this.clock.now();
      const f = photoReadinessFacet(membership.memberId as MemberId, subject, diagnostic, at);
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags,
          privacy_scope, provenance, source, confidence, status, valid_from)
        values (${app}, ${f.id}, ${membership.memberId}, ${f.kind}, ${f.value}, ${tx.array([...f.tags], "TEXT")},
          'agent_private', 'inferred', 'photo_rater', ${f.confidence}, 'confirmed', ${new Date(at)})
        on conflict (id) do update set tags=excluded.tags, confidence=excluded.confidence, valid_from=excluded.valid_from`;
    });
  }

  /** A ban on the person, or on any phone they have (platform.bans). */
  async personBanned(personId: string, transaction?: SQL): Promise<boolean> {
    const people = transaction ? new PgPeopleStore(transaction) : this.people;
    const hashes = await people.phoneHashesOf(personId);
    if (await people.isBanned(hashes[0] ?? "", personId)) return true;
    for (const h of hashes.slice(1)) if (await people.isBanned(h)) return true;
    return false;
  }

  /**
   * Staff record a verification result (PRD 40.5: liveness and age, until a vendor writes them):
   * verify:<check>:<pass|fail> on the member, agent_private, provenance "vouched". Audited before and after.
   */
  async verify(user: StaffUser, rt: NetworkRuntime, memberId: MemberId, check: "age" | "liveness", result: "pass" | "fail", note: string, expectedAgeVersion?: string): Promise<ActionResult> {
    const base = { actor: user.id, roles: user.roles, action: "safety", targetType: "member" as const, targetId: memberId, mode: "real" as const, app: rt.app.id };
    await this.audit.write({ ...base, at: this.clock.now(), ok: true, detail: { safety: "verify", check, result, note, phase: "requested" } });
    const now = new Date(this.clock.now());
    const n = await rt.scoped(async tx => {
      const [m] = await tx`select person_id from network.members where app_id = ${rt.app.id} and id = ${memberId} and account_status not in ('invited', 'removed')`;
      if (!m) return 0;
      if (check === "age" && m.person_id) {
        const [owner] = await tx`select id from platform.people where id=${m.person_id} and deleted_at is null for update`;
        if (!owner) return 0;
      }
      if (check === "age") {
        const [member] = await tx`select id from network.members where app_id = ${rt.app.id} and id = ${memberId}
          and person_id is not distinct from ${m.person_id} and account_status not in ('invited', 'removed') for update`;
        if (!member) return 0;
        if (expectedAgeVersion !== undefined) {
          const [stored] = await tx<{ revision: string }[]>`select md5(app_id || ':' || id || ':' || xmin::text) as revision
            from network.facets where app_id = ${rt.app.id} and member_id = ${memberId} and id = ${`${memberId}:verify:age`} for update`;
          if (!staffAgeCheckCurrent(expectedAgeVersion, stored?.revision ?? "pending")) return -1;
        }
      }
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${rt.app.id}, ${`${memberId}:verify:${check}`}, ${memberId}, 'fact', ${`${check} check ${result === "pass" ? "passed" : "failed"}`}, ${tx.array([`verify:${check}:${result}`], "TEXT")},
          'agent_private', 'vouched', 'staff', 0.95, 'confirmed', ${now})
        on conflict (id) do update set tags = excluded.tags, value = excluded.value, valid_from = excluded.valid_from,
          valid_to = null, source = excluded.source, status = excluded.status, provenance = excluded.provenance, privacy_scope = excluded.privacy_scope`;
      if (check === "age" && result === "pass" && m.person_id) {
        await tx`delete from platform.age_check_carryovers where person_id = ${m.person_id} and app_id = ${rt.app.id}`;
      }
      return 1;
    });
    const r: ActionResult = n === 1 ? { ok: true } : { ok: false, reason: n === -1 ? "age_check_stale" : "unknown_member" };
    if (r.ok && check === "age" && result === "fail") { const pid = await this.personOfMember(rt, memberId); if (pid) { await this.photos.deleteFor(pid, rt.app.id); await this.dropRatings(pid, rt.app.id); } }
    await this.audit.write({ ...base, at: this.clock.now(), ok: r.ok, detail: { safety: "verify", check, result, phase: "result", ...(r.ok ? {} : { reason: r.reason }) } }).catch(e => this.log(`[audit] result row failed: ${(e as Error).message}`));
    return r;
  }

  /** Reports about this app's members (the console's "Reports after a date"), newest first. Never the reporter's words. */
  async safetyReports(rt: NetworkRuntime) {
    // The console sends ?app= without a city: reports from every city runtime of the app.
    const seen = new Set<string>();
    const reports = [];
    for (const r of this.runtimes.values()) {
      if (r.app.id !== rt.app.id) continue;
      for (const report of await r.readState(n => n.safetyReports())) {
        if (seen.has(report.id)) continue;
        seen.add(report.id);
        reports.push(report);
      }
    }
    return reports.sort((a, b) => b.at - a.at);
  }

  /** The runtimes and member ids of a person, on every app (live memberships). A member from before the platform: this app only. */
  private async membersOfPerson(rt: NetworkRuntime, memberId: MemberId, knownPersonId?: string): Promise<{ personId?: string; members: { rt: NetworkRuntime; memberId: MemberId }[] }> {
    const personId = knownPersonId ?? await this.personOfMember(rt, memberId);
    if (!personId) return { members: [{ rt, memberId }] };
    const members: { rt: NetworkRuntime; memberId: MemberId }[] = [];
    for (const m of await this.people.memberships(personId)) {
      const r = await this.runtimeOfMember(m.app, m.memberId);
      if (r && staffSafetyMembershipLive(m.state)) members.push({ rt: r, memberId: m.memberId as MemberId });
    }
    if (!members.some(x => x.rt === rt && x.memberId === memberId)) members.push({ rt, memberId });
    return { personId, members };
  }

  async hold(user: StaffUser, rt: NetworkRuntime, memberId: MemberId, note: string, reportId?: string): Promise<ActionResult & { reach: string }> {
    // The console sends ?app= without a city; the primary hold belongs in the member's runtime.
    rt = await this.runtimeOfMember(rt.app.id, memberId) ?? rt;
    const origin = { app: rt.app.id, runtime: rt.id };
    const currentPerson = await this.personOfMember(rt, memberId);
    const archivedPerson = !currentPerson && reportId !== undefined
      ? await rt.scoped(tx => archivedReportSubject(tx, origin, reportId)) : undefined;
    const all = await this.membersOfPerson(rt, memberId, currentPerson ?? archivedPerson);
    const everywhere = crossAppSafety(user);
    const members = all.members.filter(x => staffSafetySelectsTarget(everywhere, archivedPerson ? x.rt.app.id === rt.app.id : x.rt === rt));
    const { personId } = all;
    const scope = durableStaffHoldScope(!!personId && everywhere, rt.app.id);
    const reach = staffSafetyActionReach(everywhere, !!personId);
    const decisionId = randomUUID();
    return { reach, ...await this.audited(rt, user, { type: "member", id: memberId }, { safety: "hold", reportId: reportId ?? null,
      scope: scope === "*" ? "every_app" : "this_app" }, async () => {
      let r: ActionResult;
      try {
        r = await rt.unitOfWork(n => {
          const result = n.holdMember(memberId, user.id, note, reportId, archivedPerson ? "archived" : undefined);
          if (result.ok && personId) {
            const at = this.clock.now();
            rt.unit.memberCommand = async tx => {
              if (archivedPerson && reportId !== undefined) await holdFromArchivedReport(tx, origin, reportId, archivedPerson, scope, decisionId, at);
              else await recordStaffHold(tx, rt.app.id, memberId, personId, scope, decisionId, at);
              if (scope === "*") await this.accountsFor(tx).recordSafetyQuarantine(personId, `hold:${note}`, rt.app.id, decisionId, at);
            };
          }
          return result;
        });
      } catch (error) {
        if (error instanceof StaffHoldStateChanged) return { ok: false, reason: "hold_changed" };
        throw error;
      }
      const hold = stepStaffSafety(initialStaffSafety, { type: "readPrimaryHold", applied: r.ok });
      if (hold.phase !== "HoldRemainingTargets") return r;
      const relatedReport = staffSafetyReportFor(false, reportId ?? "") || undefined;
      for (const x of members) {
        if (!personId || (x.rt === rt && x.memberId === memberId)) continue;
        try {
          await x.rt.unitOfWork(n => {
            const result = n.holdMember(x.memberId, user.id, note, relatedReport, archivedPerson ? "projection" : undefined);
            if (result.ok) x.rt.unit.memberCommand = tx => checkStaffHoldProjection(tx, x.rt.app.id, x.memberId, personId, decisionId, scope === "*");
            return result;
          });
        } catch (error) {
          if (!(error instanceof StaffHoldStateChanged)) throw error;
        }
      }
      return r;
    }) };
  }

  async clearMinor(user: StaffUser, rt: NetworkRuntime, memberId: MemberId, note: string): Promise<ActionResult & { apps: { app: AppId; result: string }[]; reach: string }> {
    const all = await this.membersOfPerson(rt, memberId);
    const everywhere = crossAppSafety(user);
    const members = all.members.filter(x => staffSafetySelectsTarget(everywhere, x.rt === rt));
    const apps: { app: AppId; result: string }[] = [];
    const r = await this.audited(rt, user, { type: "member", id: memberId }, { safety: "clear_minor", scope: staffSafetyAuditScope(members.length) }, async () => {
      let refusal: string | undefined;
      for (const x of members) {
        const one = await x.rt.unitOfWork(n => {
          const c = n.clearMinorSignal(x.memberId, user.id, note);
          if (!staffAgeMayReviewReports(c.ok, !c.ok && c.reason === "no_signal")) return c;
          let dismissed = 0;
          for (const rep of n.safetyReports()) {
            if (staffMinorReportDismissible(rep.subjectId === x.memberId, rep.kind === "minor", rep.status === "open")
              && n.dismissReport(rep.id, user.id, note).ok) dismissed++;
          }
          return staffAgeAppCleared(c.ok, dismissed > 0) ? { ok: true as const } : c;
        });
        apps.push({ app: x.rt.app.id, result: one.ok ? "cleared" : one.reason });
        if (!one.ok && one.reason !== "no_signal") refusal ??= one.reason;
      }
      const summary = staffAgeClearSummary(!!refusal, apps.some(a => a.result === "cleared"));
      if (summary === "ClearSucceeded" && all.personId) {
        const personId = all.personId;
        const clears: (number | undefined)[] = [];
        for (const x of all.members) clears.push(await x.rt.readState(n => n.minorClearedAt(x.memberId)));
        const known = clears.filter((at): at is number => at !== undefined);
        await rt.scoped(async tx => {
          const [signal] = await tx`select at from platform.person_minor_signals where person_id = ${personId}::uuid for update`;
          if (signal && personMinorSignalEndsEverywhere(known.length === clears.length, (signal.at as Date).getTime(), known.length ? Math.min(...known) : 0)) {
            await tx`delete from platform.person_minor_signals where person_id = ${personId}::uuid`;
          }
        });
      }
      return summary === "ClearSucceeded" ? { ok: true } : { ok: false, reason: summary === "ClearRefused" ? refusal! : "no_signal" };
    });
    return { ...r, apps, reach: staffSafetyActionReach(everywhere, !!all.personId) };
  }

  /** Dismiss a report: it no longer keeps the member out of matching. */
  dismissReport(user: StaffUser, rt: NetworkRuntime, reportId: string, note: string) {
    return this.audited(rt, user, { type: "case", id: reportId }, { safety: "dismiss_report" },
      () => rt.unitOfWork(n => {
        const result = n.dismissReport(reportId, user.id, note);
        if (result.ok) rt.unit.memberCommand = tx => dismissReportRestriction(tx, { app: rt.app.id, runtime: rt.id }, reportId);
        return result;
      }));
  }

  async ban(user: StaffUser, rt: NetworkRuntime, memberId: MemberId, by: "phone" | "person", note: string, reportId?: string): Promise<ActionResult> {
    const personId = await this.personOfMember(rt, memberId);
    const target = { type: "member" as const, id: memberId };
    const admission = stepStaffSafety(initialStaffSafety, {
      type: "startStaffBan", everywhere: crossAppSafety(user), hasPerson: !!personId, phoneOnly: by === "phone",
    });
    if (admission.phase === "BanNeedsCrossApp") return this.refused(user, rt, "ban", target, "needs_safety_everywhere");
    if (admission.phase !== "ReadingBanPhones" || !personId) return this.refused(user, rt, "ban", target, "no_person");
    const hashes = await this.people.phoneHashesOf(personId);
    const phones = stepStaffSafety(admission, { type: "readStaffBanPhones", hasPhone: hashes.length > 0 });
    if (phones.phase !== "ReadingExistingBan") return this.refused(user, rt, "ban", target, "no_phone");
    const previous = await this.people.staffBans(personId, by, hashes);
    const already = phones.phoneOnly ? hashes.every(hash => previous.some(ban => ban.phoneHash === hash)) : previous.length > 0;
    const pendingProjection = previous.some(ban => ban.projectedAt === null);
    const admitted = stepStaffSafety(phones, { type: "checkExistingStaffBan", alreadyBanned: already, pendingProjection });
    const resuming = admitted.phase === "ResumingBanProjection";
    if (admitted.phase !== "ApplyingPersonBan" && admitted.phase !== "ApplyingPhoneBan" && !resuming) {
      return this.refused(user, rt, "ban", target, "already_banned");
    }
    if (!resuming && reportId !== undefined) {
      const ownsReport = await rt.readState(n => n.safetyReports().some(report => report.id === reportId && report.subjectId === memberId));
      if (!staffSafetyReportFor(ownsReport, reportId)) return this.refused(user, rt, "ban", target, "unknown_report");
    }
    return this.audited(rt, user, target, { safety: "ban", by, reportId: (resuming ? previous.find(b => b.projectedAt === null)?.reportId : reportId) ?? null, resuming }, async () => {
      const at = this.clock.now();
      if (!resuming) {
        const rows: Ban[] = (hashes.length ? hashes : [null]).map(phoneHash => ({
          id: `ban_${randomUUID()}`, scope: by, personId, phoneHash, reason: note, reportId: reportId ?? null, bannedBy: user.id, at,
        }));
        for (const ban of rows) await this.people.ban(ban, { deduplicateScope: true });
      }
      const pending = (await this.people.staffBans(personId, by, hashes)).filter(ban => ban.projectedAt === null);
      const saved = pending[0];
      if (!saved) return { ok: true };
      const bannedHashes = [...new Set([...hashes, ...pending.flatMap(ban => ban.phoneHash ? [ban.phoneHash] : [])])];
      for (const h of bannedHashes) await this.people.suppress(h, "banned", at);
      await this.photos.banMediaForPerson(personId);
      await this.accounts.recordSafetyQuarantine(personId, `ban:${saved.reason}`, rt.app.id, saved.id, at);
      await this.dropRatings(personId);
      await this.people.restrictBannedMemberships(personId);
      await this.vouching.revokeForAbuse({
        voucheePersonId: personId,
        reason: saved.reason,
        at,
      }).catch(err => {
        this.log(`[vouching] abuse revocation skipped on ban (${rt.id}): ${err instanceof Error ? err.message : String(err)}`);
      });
      for (const runtime of this.runtimes.values()) runtime.invalidateSnapshotCache();
      const { members } = await this.membersOfPerson(rt, memberId, personId);
      for (const x of members) {
        const r = await x.rt.unitOfWork(n => {
          const ownsReport = saved.reportId !== null && n.safetyReports().some(report => report.id === saved.reportId && report.subjectId === x.memberId);
          const ownReport = staffSafetyReportFor(ownsReport, saved.reportId ?? "") || undefined;
          const marked = n.markBanned(x.memberId, saved.bannedBy, saved.reason, ownReport);
          if (marked.ok) x.rt.unit.memberCommand = async tx => {
            await tx`update network.members set account_status='restricted'
              where app_id=${x.rt.app.id} and id=${x.memberId} and person_id=${personId}::uuid and account_status not in ('removed','invited')`;
          };
          return marked;
        });
        if (!r.ok) return r;
      }
      for (const banned of this.banListeners) await banned(bannedHashes);
      await this.people.completeStaffBans(pending.map(ban => ban.id), this.clock.now());
      return { ok: true };
    });
  }

  /** Audit the requested safety action, run it, then write its result. */
  private async audited(rt: NetworkRuntime, user: StaffUser, target: { type: NonNullable<AuditEntry["targetType"]>; id: string }, detail: Row, fn: () => Promise<ActionResult>): Promise<ActionResult> {
    return this.auditedRun({ actor: user.id, roles: user.roles, action: "safety", targetType: target.type, targetId: target.id, mode: "real", app: rt.app.id }, { ...detail, network: rt.id }, fn);
  }

  private async auditedRun<T extends ActionResult>(base: Omit<AuditEntry, "at" | "ok" | "detail">, detail: Row, fn: () => Promise<T>): Promise<T> {
    await this.audit.write({ ...base, at: this.clock.now(), ok: true, detail: { ...detail, phase: "requested" } });
    const audited = stepStaffSafety(initialStaffSafety, { type: "recordRequestedSafetyAudit" });
    if (audited.phase !== "PerformingAuditedAction") throw new Error("Safety action requires a request audit");
    const r = await fn();
    if (stepStaffSafety(audited, { type: "recordCompletedSafetyAction" }).phase === "RecordingAuditResult") {
      await this.audit.write({ ...base, at: this.clock.now(), ok: r.ok, detail: { ...detail, phase: "result", ...(r.ok ? {} : { reason: r.reason }) } })
        .catch(e => this.log(`[audit] result row failed: ${(e as Error).message}`));
    }
    return r;
  }

  /** A refused staff action, audited (requested and result rows) without running anything. */
  private async refused(user: StaffUser, rt: NetworkRuntime, safety: string, target: { type: NonNullable<AuditEntry["targetType"]>; id: string }, reason: string): Promise<ActionResult> {
    const base = { actor: user.id, roles: user.roles, action: "safety", targetType: target.type, targetId: target.id, mode: "real" as const, app: rt.app.id };
    await this.audit.write({ ...base, at: this.clock.now(), ok: false, detail: { safety, network: rt.id, phase: "refused", reason } });
    return { ok: false, reason };
  }

  /**
   * Staff read a member's photos (GET /members/:id/photos, X-Network-Reason): admin or safety, a typed
   * reason, verified adults only (checked again here and in PhotoService). The audit row is written
   * before any link is made; refusals are audited too. Links work for 5 minutes and go through the backend.
   */
  async staffPhotos(user: StaffUser, rt: NetworkRuntime, memberId: MemberId, reason: string): Promise<{ ok: true; photos: { id: string; url: string; expiresAt: number }[] } | { ok: false; reason: string }> {
    const base = { actor: user.id, roles: user.roles, action: "read_photos", targetType: "member" as const, targetId: memberId, mode: "real" as const, app: rt.app.id };
    // The photo consent says a person on the safety team looks "only after a report": an open report (or
    // an open safety case) about this member is required, and its id goes in the audit row.
    const ground = await rt.readState(n => {
      const report = n.safetyReports().find(r => r.subjectId === memberId && (r.status === "open" || r.status === "held"));
      if (report) return { reportId: report.id };
      const c = n.safetyCases().find(x => x.memberId === memberId && (x.status === "open" || x.status === "held"));
      return c ? { caseId: c.id } : undefined;
    });
    if (!ground) {
      await this.audit.write({ ...base, at: this.clock.now(), ok: false, detail: { reason, phase: "refused", refused: "no_report" } });
      return { ok: false, reason: "no_report" };
    }
    await this.audit.write({ ...base, at: this.clock.now(), ok: true, detail: { reason, phase: "requested", ...ground } });
    const personId = await this.personOfMember(rt, memberId);
    const r = personId ? await this.photos.staffLinks(personId, rt.app.id, this.photoBaseUrl ?? `https://${rt.app.domain}`) : { ok: false as const, reason: "adults_only" as const };
    await this.audit.write({ ...base, at: this.clock.now(), ok: r.ok, detail: { phase: "result", ...(r.ok ? { photos: r.value.length } : { reason: r.reason }) } }).catch(e => this.log(`[audit] result row failed: ${(e as Error).message}`));
    return r.ok ? { ok: true, photos: r.value } : { ok: false, reason: r.reason };
  }

  setMatching(user: StaffUser, on: boolean, rt = this.main) {
    if (on && !rt.matchingAllowed) {
      // A refused attempt is audited too.
      return this.audit.write({ actor: user.id, roles: user.roles, action: "config", targetType: "config", targetId: `matching_${rt.id}`, mode: "real", app: rt.app.id, at: this.clock.now(), ok: false, detail: { matching: on, network: rt.id, phase: "refused", reason: "matching_not_allowed" } })
        .then(() => ({ ok: false, reason: "matching_not_allowed" }) as ActionResult);
    }
    return this.staffAction(rt, user, "config", { type: "config", id: `matching_${rt.id}` }, { matching: on }, n => { n.setMatchingEnabled(on, user.id); return { ok: true }; });
  }

  async setTeenIntros(user: StaffUser, on: boolean, rt = this.main): Promise<ActionResult | { ok: false; reason: string; changed: string[]; failed: string[] }> {
    const refuse = async (networks: NetworkRuntime[], reason: string): Promise<ActionResult> => {
      for (const r of networks) {
        await this.audit.write({ actor: user.id, roles: user.roles, action: "config", targetType: "config", targetId: `teen_intros_${r.id}`, mode: "real", app: r.app.id,
          at: this.clock.now(), ok: false, detail: { teenIntros: on, network: r.id, reason } });
      }
      return { ok: false, reason };
    };
    if (!teenIntroSwitchAllowed(on, teenFriendApp(rt.app.id))) return refuse([rt], "teen_intros_not_offered");
    const roles: StaffRole[] = on ? ["admin"] : ["admin", "safety"];
    const targets = [...this.runtimes.values()].filter(r => teenFriendApp(r.app.id)).sort((a, b) => a.id.localeCompare(b.id));
    if (!targets.length) return refuse([rt], "teen_intros_not_offered");
    if (on && !allowMinorsFromEnv(this.env)) return refuse(targets, "minors_disabled_by_launch_policy");
    const missing = targets.filter(r => !allowed(user, roles, r.app.id, "real"));
    if (missing.length) return refuse(missing, "forbidden");
    const changed: string[] = [], failed: string[] = [];
    let refused: string | undefined;
    for (const r of targets) {
      const one = await this.staffAction(r, user, "config", { type: "config", id: `teen_intros_${r.id}` }, { teenIntros: on },
        n => on ? n.resumeTeenIntros(user.id) : n.stopTeenIntros(user.id))
        .catch((e: Error): ActionResult => { this.log(`[teen-intros] ${r.id} failed: ${e.message}`); return { ok: false, reason: "teen_intros_write_failed" }; });
      if (one.ok) changed.push(r.id);
      else { failed.push(r.id); refused ??= one.reason; }
    }
    return refused === undefined ? { ok: true } : { ok: false, reason: refused, changed, failed };
  }

  reportOlderThanStated(user: StaffUser, rt: NetworkRuntime, memberId: MemberId): Promise<ActionResult> {
    return this.audited(rt, user, { type: "member", id: memberId }, { safety: "older_than_stated" }, () => rt.unitOfWork(n => n.reportOlderThanStated(memberId, user.id)));
  }

  /** Health of one network (default The Network), plus a summary of every network the user holds a role for. */
  async health(rt = this.main, user?: StaffUser) {
    const base = await rt.health();
    this.judgeQualifications ??= readJudgeQualifications(line => this.log(line));
    const qualified = qualifiedJudge(this.judgeQualifications, this.judgeModel);
    const h = { ...base, reviewJudge: { ...base.reviewJudge, qualified }, agePolicy: agePolicySummary(this.env), vouchingPolicy: this.vouching.policySummary() };
    if (this.runtimes.size < 2) return h;
    const networks = [];
    for (const r of this.runtimes.values()) {
      if (user && r !== rt && !allowed(user, ["admin", "reviewer", "safety", "analyst"], r.app.id, "real")) continue;
      const x = r === rt ? base : await r.health();
      networks.push({ network: x.network, app: x.app, matchingAllowed: x.matchingAllowed, matchingEnabled: x.matchingEnabled, teenIntrosEnabled: x.teenIntrosEnabled, lastTick: x.lastTick.thisInstance, lockHolder: x.lockHolder, backlog: x.backlog });
    }
    return { ...h, networks };
  }

  /** Agent actions inherit one completed open turn; receipts stay on that original inbound owner. */
  private assertLockedRoute(value: unknown): void {
    if (this.routePolicy && (!routeEnvelopeAllowed(this.routePolicy, value, this.clock.now())
      || !sameNetworkAuthority(value, this.routePolicy.authority))) throw new RouteAuthorityExpiredError();
  }

  private async sharedAction(path: string, b: Row, signedId: string, raw: string): Promise<Response> {
    const stateAction = path === SET_STATE_PATH;
    const keys = stateAction ? ["channel","messageId","app","memberId","idempotencyKey","state","from","until","note"]
      : path === SIGNALS_PATH ? ["channel","messageId","app","memberId","signals"] : ["channel","messageId","app","memberId"];
    if (b.networkAuthority !== undefined) keys.push("networkAuthority");
    const key = stateAction ? b.idempotencyKey : `${b.messageId}:${path === SIGNALS_PATH ? "signals" : "updates"}`;
    const idOk = path === UPDATES_PATH ? (signedId === b.messageId || signedId === key) : signedId === key;
    if (!isAppId(b.app) || typeof b.memberId !== "string" || !b.memberId.trim() || b.memberId.length > 256
      || typeof key !== "string" || !key.trim() || key.length > 512 || /[\r\n\u0000]/.test(key) || !idOk
      || Object.keys(b).length !== keys.length || Object.keys(b).some(name => !keys.includes(name))) return json({error:"invalid_request"},400);
    const app = b.app, memberId = b.memberId;
    let window: {state: SetStateRequest["state"]; from: string|null; until: string|null; note: string|null} | undefined;
    if (stateAction) {
      const date = (value: unknown) => value === null || (typeof value === "string" && value.length <= 64
        && /T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value)));
      if (!["open","busy","traveling","paused"].includes(b.state as string) || !date(b.from) || !date(b.until)
        || (b.note !== null && (typeof b.note !== "string" || b.note.length > 300))
        || (b.from !== null && b.until !== null && Date.parse(b.until as string) <= Date.parse(b.from as string))) return json({error:"invalid_state_window"},400);
      window = {state:b.state as SetStateRequest["state"], from:b.from === null ? null : new Date(b.from as string).toISOString(),
        until:b.until === null ? null : new Date(b.until as string).toISOString(), note:b.note as string|null};
    }
    const signals = path === SIGNALS_PATH ? parseAgentSignals(b.signals) : undefined;
    if (path === SIGNALS_PATH && !signals) return json({error:"invalid_signals"},400);
    const turnId = `msg:${b.channel}:${b.messageId}`;
    const [original] = await this.sql`select sender_hash,response from platform.inbound where id=${turnId} and status='done'`;
    if (!original || original.response?.outcome !== "open" || original.response.app !== app || original.response.memberId !== memberId) return json({error:"turn_scope_invalid",retryable:false},403);
    const who = await this.accounts.byPhoneHash(original.sender_hash), rt = await this.runtimeOfMember(app, memberId);
    if (!who || !rt) return json({error:"membership_unavailable",retryable:false},403);
    const authorized = async () => (await this.accounts.activeMembership(rt.app,{e164:who.e164,personId:who.person.id}))?.membership.memberId === memberId;
    if (!await authorized()) return json({error:"membership_unavailable",retryable:false},403);
    if (path === UPDATES_PATH && !this.notify) return json({error:"canonical_updates_unavailable",retryable:false},503);
    const id = createHash("sha256").update(JSON.stringify([turnId,path,key])).digest("hex"), digest = createHash("sha256").update(raw).digest("hex");
    const lock = async (tx: SQL) => {
      await tx`select id from platform.people where id=${who.person.id} and deleted_at is null for update`;
      await tx`select set_config('app.app_id',${app},true)`;
      await tx`select member_id from platform.memberships where person_id=${who.person.id} and app_id=${app} for update`;
      await tx`select id from network.members where app_id=${app} and id=${memberId} for update`;
      const [turn] = await tx`select status,response,sender_hash,action_receipts,network_authority from platform.inbound where id=${turnId} for update`;
      if (!turn || turn.status !== "done" || turn.sender_hash !== original.sender_hash || turn.response?.outcome !== "open"
        || turn.response.app !== app || turn.response.memberId !== memberId || !await authorized()) throw new Error("Original turn authority changed");
      this.assertLockedRoute(turn.network_authority);
      return turn;
    };
    try {
      const claim = await this.sql.begin(async tx => {
        const turn = await lock(tx), prior = turn.action_receipts[id];
        if (prior) {
          if (prior.requestHash !== digest) return {response:json({error:"action_conflict",retryable:false},409)};
          if (prior.state !== "completed") return {response:json({error:"action_unresolved",retryable:false},409)};
          return {response:json(stateAction ? {...prior.response,replayed:true} : prior.response)};
        }
        if (Object.keys(turn.action_receipts).length >= 16) return {response:json({error:"action_limit",retryable:false},429)};
        if (window?.until && Date.parse(window.until) <= this.clock.now()) return {response:json({error:"expired_state_window"},400)};
        await tx`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${id}],${{requestHash:digest,state:"processing"}}::jsonb) where id=${turnId}`;
        return {response:null};
      });
      if (claim.response) return claim.response;
      const complete = async (tx: SQL, result: Row) => {
        this.assertLockedRoute(b.networkAuthority);
        const saved = await tx`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${id}],${{requestHash:digest,state:"completed",response:result}}::jsonb)
          where id=${turnId} and status='done' and action_receipts->${id}->>'requestHash'=${digest} and action_receipts->${id}->>'state'='processing' returning id`;
        if (!saved.length) throw new Error("Action ownership changed before completion");
      };
      if (path === UPDATES_PATH) {
        if (!await authorized()) throw new Error("Membership revoked before updates");
        // Seen state, surface activity and the action receipt commit together. A
        // blocked notification write may outlive the route window; complete()
        // rechecks it and rolls the entire transaction back in that case.
        if (this.notify!.store instanceof PgNotifyStore) {
          const result = await this.sql.begin(async tx => {
            await lock(tx);
            const notifications = new Notifier(new PgNotifyStore(tx), {get: personId => this.notifyRecipient(personId)}, this.notify!.cfg);
            const items = await notifications.readUpdates(who.person.id, "web", this.clock.now(), undefined, {
              app, ...this.gatedUpdateRead(items => this.inboxUpdateOutcomes(tx, who.person.id, app, items, passesOutputGate)),
            });
            const result = {items:items.map(item => ({summary:item.summary}))};
            await complete(tx, result);
            return result;
          });
          return json(result);
        }
        if (this.routePolicy) return json({error:"canonical_updates_unavailable",retryable:false},503);
        const result = {items:(await this.updatesFor(who.person.id,app,"web",undefined,passesOutputGate)).map(item=>({summary:item.summary}))};
        await this.sql.begin(async tx=>{await lock(tx);await complete(tx,result);});
        return json(result);
      }
      const act = async (tx: SQL) => {
        await lock(tx);
        let result: Row;
        if (window) {
          const [member] = await tx`select participation_state,participation_window from network.members where app_id=${app} and id=${memberId}`;
          const participation = effectiveParticipation(member,this.clock.now()), prior = participation.window;
          const previous = participation.active ? prior!.state : participation.state === "quiet" ? "busy" : participation.state === "paused" ? "paused" : "open";
          const scheduled = window.state === "traveling" || window.from !== null || window.until !== null || window.note !== null;
          const nextWindow = scheduled ? window : null;
          const base = scheduled ? member.participation_state : effectiveParticipation({...member,participation_window:window},this.clock.now()).state;
          const unchanged = base === member.participation_state && (nextWindow === null ? prior === null : !!prior
            && nextWindow.state === prior.state && nextWindow.from === prior.from && nextWindow.until === prior.until && nextWindow.note === prior.note);
          result = {eventId:null,previous,current:window.state,from:window.from,until:window.until,committedAt:new Date(this.clock.now()).toISOString(),replayed:false,unchanged};
          if (!unchanged) {
            await tx`update network.members set participation_state=${base},participation_window=${nextWindow}::jsonb where app_id=${app} and id=${memberId}`;
            const [event] = await tx`insert into network.events(app_id,at,actor_type,actor_id,type,object_type,object_id,payload)
              values(${app},${new Date(this.clock.now())},'member',${memberId},'member_state_requested','member',${memberId},${{state:window.state,from:window.from,until:window.until}}::jsonb) returning id`;
            result.eventId = String(event.id);
          }
        } else {
          result = await recordAgentSignals(tx,{runtime:rt,memberId:memberId as MemberId,personId:who.person.id,e164:who.e164,actionId:id,signals:signals!,now:this.clock.now()});
        }
        await complete(tx,result);
        return result;
      };
      if (!signals) return json(await this.sql.begin(act));
      const concern = agentSignalsOpenCase(signals);
      let recorded: Row | undefined;
      await rt.unitOfWork(n => {
        if (concern) n.recordAgentSafetyConcern(memberId as MemberId);
        rt.unit.memberCommand = async tx => { recorded = await act(tx); };
      });
      if (!recorded) throw new Error("Agent signal unit saved no receipt");
      if (concern) this.log(`[alert] ${app}: an agent safety concern waits for safety staff (GET /signals)`);
      return json(recorded);
    } catch (error) {
      if (error instanceof RouteAuthorityExpiredError) return json({error:"route_authority_invalid",retryable:false},403);
      const unresolved = await this.sql`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${id}],${{requestHash:digest,state:"unresolved"}}::jsonb)
        where id=${turnId} and status='done' and action_receipts->${id}->>'requestHash'=${digest} and action_receipts->${id}->>'state'='processing' returning id`;
      if (unresolved.length && signals && agentSignalsOpenCase(signals)) {
        this.log(`[alert] ${app}: an agent safety concern for member ${memberId} ended unresolved and did not reach safety staff: ${(error as Error).message}`);
      }
      return json({error:"action_unresolved",retryable:false},409);
    }
  }

  private collectMemberReply(rt: NetworkRuntime, reply: CollectedReply, memberId: string, to: string, store: (tx: SQL) => Promise<boolean>): Promise<boolean> {
    const guard = collectedReplyGuard(rt.adapter);
    const line = {id: reply.id, memberId, to, kind: "reply" as const, text: reply.body};
    return this.sql.begin(async tx => {
      if (!collectedReplyMayLeave((await guard.collectedLeaks(tx, line)).length)) return false;
      if (!await store(tx)) return false;
      await guard.recordCollected(tx, [line]);
      return true;
    });
  }

  private async openReplayFixedReply(rt: NetworkRuntime, input: TurnRequest, cached: Extract<TurnResponse, {outcome: "open"}>, accountEligible: boolean): Promise<TurnResponse | undefined> {
    const id = `msg:${input.channel}:${input.messageId}`;
    const reply = contextUnavailableReply(id);
    const response: TurnResponse = {outcome: "handled", replies: [reply.body], replyIds: [reply.id], delivery: "collected", replyKind: "reply",
      accountEligible, app: cached.app, memberId: cached.memberId, reason: "context_unavailable"};
    const saved = await this.collectMemberReply(rt, reply, cached.memberId, input.from, tx => this.inbox.answerOpenReplay(tx, id, reply, response));
    if (saved) {
      this.log(`[alert] ${cached.app}: a replayed turn's context is unavailable; the replay answers with the fixed reply`);
      return response;
    }
    const [stored] = await this.sql`select response from platform.inbound where id=${id} and status='done'`;
    return stored?.response?.outcome === "handled" ? stored.response as TurnResponse : undefined;
  }

  private async sharedTurn(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method !== "POST") return json({error: "method_not_allowed"}, 405);
    if (url.search) return json({error: "invalid_request"}, 400);
    const bytes = await readCapped(req, MAX_BODY_BYTES);
    if (bytes === "too_large") return json({error: "payload_too_large"}, 413);
    let raw: string;
    try { raw = new TextDecoder("utf-8", {fatal: true}).decode(bytes); }
    catch { return json({error: "invalid_request"}, 400); }
    const auth = await svcVerify(this.env.SERVICE_TURN_SECRET, {method: req.method, path: url.pathname, headers: req.headers, body: raw, nowS: Math.floor(this.clock.now()/1000)});
    if (!auth.ok) return json({error: auth.reason}, auth.reason === "no_secret" ? 503 : 401);
    let b: Row;
    try { b = parseCloudJson(raw) as Row; } catch { return json({error: "invalid_request"}, 400); }
    if (!b || typeof b !== "object" || Array.isArray(b) || (b.channel !== "blooio" && b.channel !== "twilio")
      || typeof b.messageId !== "string" || !b.messageId.trim() || b.messageId.length > 512 || /[\r\n\u0000]/.test(b.messageId)) return json({error: "invalid_request"}, 400);
    if (!routeEnvelopeAllowed(this.routePolicy, b.networkAuthority, this.clock.now())) return json({error:"route_authority_invalid"},403);
    if (this.routePolicy) {
      const [original] = await this.sql`select network_authority from platform.inbound where id=${`msg:${b.channel}:${b.messageId}`}`;
      if (original) {
        if (!sameNetworkAuthority(original.network_authority, this.routePolicy.authority)) return json({error:"route_authority_invalid"},403);
      } else if (url.pathname !== TURN_PATH || this.clock.now() >= this.routePolicy.admitUntil) {
        return json({error:"route_admission_closed"},403);
      }
    }
    if ([SET_STATE_PATH,SIGNALS_PATH,UPDATES_PATH].includes(url.pathname)) return this.sharedAction(url.pathname,b,auth.id,raw);
    const digest = createHash("sha256").update(raw).digest("hex");
    const id = `msg:${b.channel}:${b.messageId}`;
    if (url.pathname === TURN_RECEIPT_PATH) {
      if (auth.id !== `${b.messageId}:receipt` || Object.keys(b).length !== (b.networkAuthority === undefined ? 6 : 7)
        || Object.keys(b).some(k => !["channel","messageId","replyIds","providerMessageIds","historyRecorded","outcome","networkAuthority"].includes(k))
        || !Array.isArray(b.replyIds) || !b.replyIds.every(x => typeof x === "string")
        || !Array.isArray(b.providerMessageIds) || !b.providerMessageIds.every(x => typeof x === "string" && x.trim())
        || typeof b.historyRecorded !== "boolean" || !["accepted", "unknown", "rejected"].includes(b.outcome as string)) return json({error: "invalid_request"}, 400);
      const delivery = b.outcome as TurnReceiptRequest["outcome"];
      const replyIds = b.replyIds as string[];
      const phase = await this.sql.begin(tx => recordSignedTurnReceipt({
        digest, delivery, replyIds, providerIds: (b.providerMessageIds as string[]).length > 0, history: b.historyRecorded === true,
      }, {
        readTurn: async () => {
          const [claim] = await tx<{
            status: string;
            response: TurnResponse | null;
            receipt_hash: string | null;
            receipt: TurnReceiptRequest | null;
            replies: CollectedReply[];
            network_authority: unknown;
          }[]>`select status,response,receipt_hash,receipt,replies,network_authority from platform.inbound where id=${id} for update`;
          if (claim?.status !== "done" || claim.response?.outcome !== "handled") return undefined;
          return { ...claim, response: claim.response, knownApp: isAppId(claim.response.app) };
        },
        authorityIsCurrent: claim => !this.routePolicy || routeEnvelopeAllowed(this.routePolicy, claim.network_authority, this.clock.now()),
        receiptValuesMatch: claim => isDeepStrictEqual(claim.receipt, b),
        writeReplies: async ({ response }, status) => {
          if (!isAppId(response.app)) return;
          await tx`select set_config('app.app_id', ${response.app}, true)`;
          await tx`update network.messages set status=${status} where app_id=${response.app} and inbound_id=${id}
            and id in ${tx(replyIds)} and status = any(${tx.array(gatewayReceiptMoves(delivery), "TEXT")})`;
          const runtime = response.memberId ? await this.runtimeOfMember(response.app, response.memberId) : this.runtimeFor(response.app);
          if (runtime) await collectedReplyGuard(runtime.adapter).collectedReceipt(tx, replyIds, delivery, this.clock.now(),
            b.channel === "blooio" ? b.providerMessageIds as string[] : undefined);
        },
        writeReceipt: async () => {
          await tx`update platform.inbound set receipt_hash=${digest},receipt=${b}::jsonb where id=${id}`;
        },
      }));
      switch (phase) {
        case "TurnUnavailable": return json({error: "turn_unavailable", retryable: false}, 409);
        case "AuthorityInvalid": return json({error: "route_authority_invalid", retryable: false}, 403);
        case "Conflict": return json({error: "receipt_conflict", retryable: false}, 409);
        case "ScopeInvalid": return json({error: "receipt_scope_invalid", retryable: false}, 409);
        case "DeliveryInvalid": return json({error: "invalid_receipt", retryable: false}, 400);
      }
      if (receiptAccepted(delivery)) {
        const [claim]=await this.sql`select response from platform.inbound where id=${id}`;
        if (isAppId(claim?.response?.app)) await (claim.response.memberId ? await this.runtimeOfMember(claim.response.app, claim.response.memberId) : this.runtimeFor(claim.response.app))?.projectNotifications();
      }
      return json({ok: true, replayed: phase === "Replayed"});
    }
    if (auth.id !== b.messageId || Object.keys(b).some(k => !["messageId","replyToMessageId","channel","from","to","text","transport","receivedAt","app","networkAuthority"].includes(k))
      || (b.replyToMessageId !== undefined && (b.channel !== "blooio" || typeof b.replyToMessageId !== "string" ||
        !b.replyToMessageId.trim() || b.replyToMessageId.length > 512 || /[\r\n\u0000]/.test(b.replyToMessageId)))
      || typeof b.from !== "string" || normalizePhone(b.from) !== b.from
      || (b.to !== null && (typeof b.to !== "string" || normalizePhone(b.to) !== b.to))
      || typeof b.text !== "string" || !b.text.trim() || !["imessage","sms","rcs","unknown"].includes(b.transport as string)
      || typeof b.receivedAt !== "number" || !Number.isSafeInteger(b.receivedAt) || b.receivedAt < 0 || b.receivedAt > 8_640_000_000_000_000 || (b.app !== undefined && !isAppId(b.app))) return json({error: "invalid_request"}, 400);
    const input = b as unknown as TurnRequest;
    const admission = async (app: AppId | undefined) => {
      const person = await this.accounts.personFor(input.from);
      const age = await this.accounts.lowestAge(input.from, person);
      const held = await this.accounts.held(input.from), banned = await this.accounts.banned(input.from, person);
      const optedOut = !!app && resolveConsent(await this.people.lastConsent(input.from, app)) === "opted_out";
      const allowed = !held && !banned && !(await this.people.isSuppressed(this.phoneKey(input.from))) && !optedOut;
      return {person, age, allowed, held, banned, optedOut};
    };
    const result = await this.inbox.signed(input, digest, async turn => {
      const outcome = await this.inbound({kind: "message", channel: input.channel, messageId: input.messageId, from: input.from, to: input.to,
        ...(input.replyToMessageId !== undefined ? { replyToMessageId: input.replyToMessageId } : {}),
        chatId: input.from, isGroup: false, text: input.text, mediaUrls: [], transport: input.transport, receivedAt: input.receivedAt}, {app: input.app});
      if (outcome === "duplicate") throw new Error("Unresolved turn effects");
      const [row] = await this.sql`select replies from platform.inbound where id=${turn.id}`;
      const collected = row.replies as CollectedReply[];
      if (turn.confirmation && !collected.some(r => r.kind === "compliance")) {
        const confirmationRuntime = turn.app && this.runtimeFor(turn.app);
        if (!confirmationRuntime) throw new Error("A confirmation needs the runtime of its app");
        const conf: CollectedReply = {...turn.confirmation, kind: "compliance"};
        if (await this.collectDirect(confirmationRuntime, input.from, conf)) collected.push(conf);
      }
      const {person, age, allowed: policyAllowed} = await admission(turn.app);
      if (outcome === "left" || (age !== undefined && !canJoin(age))) turn.memberId = undefined;
      const accountEligible = policyAllowed && age !== undefined && canJoin(age);
      const onboarding = policyAllowed && age === undefined && outcome === "join_asked" && !turn.memberId;
      const rt = turn.app ? (turn.memberId ? await this.runtimeOfMember(turn.app, turn.memberId) : this.runtimeFor(turn.app)) : undefined;
      const binding = rt && turn.memberId ? await this.accounts.activeMembership(rt.app, {e164: input.from, personId: person?.id ?? null}) : undefined;
      const gatheringFollowup = outcome === "gathering_followup" && collected.length > 0 && gatheringFollowupCommand(input.text) !== undefined;
      if (gatheringFollowup && accountEligible && rt && turn.memberId && binding?.membership.memberId === turn.memberId) {
        const memberId = turn.memberId;
        await rt.unitOfWork(net => net.noteGatheringFollowupReply(memberId))
          .catch(() => this.log(`[gathering] followup engagement waits (${rt.id})`));
        await this.lineAdapter()?.engaged?.(input.from);
      }
      if (SIGNED_COMMAND_REPLIES.has(outcome) && collected.length > 0 && accountEligible && rt && turn.memberId && binding?.membership.memberId === turn.memberId) {
        const memberId = turn.memberId;
        await rt.unitOfWork(net => net.signedMemberHeard(memberId))
          .catch(() => this.log(`[participation] settings engagement waits (${rt.id})`));
        await this.lineAdapter()?.engaged?.(input.from);
      }
      // DELETE PHOTOS works on every line, even when no Love runtime can answer.
      // The inbound still resets the line once, without recording a collected reply.
      const silentPhotoDelete = outcome === "photo_delete" && collected.length === 0;
      if (outcome !== "membership_status" && (!SIGNED_COMMAND_REPLIES.has(outcome) || silentPhotoDelete) && outcome !== "gathering_followup" && accountEligible && binding && binding.membership.memberId === turn.memberId) {
        await this.lineAdapter()?.engaged?.(input.from);
      }
      if (outcome === "open" && !collected.length && turn.app && turn.memberId) {
        const member = binding?.membership.memberId === turn.memberId;
        const context = member ? await rt!.sharedContext(turn.memberId) : null;
        if (openTurnAnswer(!!context) === "AnswerOpen" && context) {
          if (accountEligible && this.notify && binding) {
            const channel = input.transport === "sms" ? "sms" : "imessage";
            await this.notify.threadReply(binding.person.id, channel, this.clock.now())
              .catch(e => this.log(`[notify] thread reply not recorded: ${(e as Error).message}`));
          }
          return {outcome: "open", channel: input.channel, app: turn.app, memberId: turn.memberId, context};
        }
        const replyRuntime = rt ?? this.runtimeFor(turn.app);
        if (unavailableReplySent(policyAllowed, age !== undefined && !canJoin(age)) && replyRuntime) {
          const unavailable = contextUnavailableReply(turn.id);
          const sent = member
            ? await this.collectMemberReply(replyRuntime, unavailable, turn.memberId, input.from, async tx => { await this.inbox.collect(tx, [unavailable]); return true; })
            : await this.collectDirect(replyRuntime, input.from, unavailable);
          if (sent) collected.push(unavailable);
          this.log(`[alert] ${turn.app}: a member's context is unavailable; the turn answers with the fixed reply`);
        }
      }
      if (outcome === "no_network" || outcome === "unknown_sender") return {outcome: "ignored", reason: outcome};
      return {outcome: "handled", replies: collected.map(r => r.body), replyIds: collected.map(r => r.id), delivery: "collected",
        replyKind: collected.length && collected.every(r => r.kind === "compliance") ? "compliance" : "reply", accountEligible,
        app: turn.app ?? null, memberId: turn.memberId ?? null, reason: onboarding ? "onboarding_asked" : outcome === "open" ? "context_unavailable" : outcome, ...(turn.consent ? {consent: turn.consent} : {})} satisfies TurnResponse;
    }, this.routePolicy?.admitUntil);
    if (result.status === 200 && result.body && typeof result.body === "object" && "outcome" in result.body && result.body.outcome === "open") {
      const cached = result.body as Extract<TurnResponse, {outcome: "open"}>;
      const rt = await this.runtimeOfMember(cached.app, cached.memberId);
      const binding = rt && await this.accounts.activeMembership(rt.app, {e164: input.from, personId: null});
      const number = await admission(cached.app);
      const sameMember = binding?.membership.memberId === cached.memberId;
      const current = sameMember ? await rt!.sharedContext(cached.memberId) : null;
      const replay = openReplayAnswer(storedReplyAdmitted(true, number.optedOut, number.held, number.banned), sameMember, !!current);
      if (replay === "ReplayCurrentContext" && current) return turnJson({...cached, context: current});
      if (replay === "ReplayFixedReply" && rt) {
        const answered = await this.openReplayFixedReply(rt, input, cached, number.allowed && number.age !== undefined && canJoin(number.age));
        if (answered) return turnJson(answered);
      }
      return json({error: "turn_context_changed", retryable: false}, 409);
    }
    if (result.status===200 && result.body && typeof result.body==="object" && "outcome" in result.body && result.body.outcome==="handled") {
      const handled=result.body as Extract<TurnResponse,{outcome:"handled"}>;
      if (handled.replyKind !== "compliance" && handled.app && handled.memberId && handled.replyIds?.length) {
        const memberId = handled.memberId;
        const rt = await this.runtimeOfMember(handled.app, memberId);
        const replyIds = handled.replyIds;
        const bookingRuntime = rt ?? this.runtimeFor(handled.app);
        if (bookingRuntime && await bookingRuntime.scoped(tx => peerOpportunityContactRestricted(tx, bookingRuntime.app.id, memberId, replyIds, this.clock.now()))) {
          return json({ error: "turn_opportunity_blocked", retryable: false }, 409);
        }
        if (bookingRuntime && await bookingRuntime.scoped(tx =>
          originalBookingNoticeStale(tx, bookingRuntime.app.id, bookingRuntime.pg.id, replyIds, this.clock))) {
          return json({ error: "turn_booking_changed", retryable: false }, 409);
        }
        if (bookingRuntime && !await bookingRuntime.scoped(tx =>
          bookingRuntime.gatheringRepeatRepliesCurrent(tx, memberId, input.from, replyIds, handled.replies))) {
          return json({ error: "turn_gathering_repeat_changed", retryable: false }, 409);
        }
        if (bookingRuntime && isCareerDomain(bookingRuntime.app.id) && !await bookingRuntime.scoped(tx =>
          bookingRuntime.careerHireRepliesCurrent(tx, memberId, replyIds, handled.replies))) {
          return json({ error: "turn_career_search_changed", retryable: false }, 409);
        }
        const schedulingIds = replyIds.filter(id => id.startsWith(RESCHEDULE_QUEUE_PREFIX));
        if (schedulingIds.length) {
          const current = await rt?.readState(async net => {
            const binding = await this.accounts.activeMembership(rt.app, { e164: input.from, personId: null });
            return binding?.membership.memberId === memberId && schedulingIds.every(id => net.rescheduleReplyCurrent(memberId, id));
          });
          if (!current) return json({ error: "turn_booking_time_changed", retryable: false }, 409);
        }
      }
      if (handled.reason === "calendar_invite" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const allowed = rt && memberId && handled.replies.length === 1 && calendarInviteRequest(input.text)
          && await rt.scoped(tx => calendarReplyCurrent(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }, handled.replies[0]!, () => this.clock.now()));
        if (!allowed) return json({ error: "turn_calendar_invite_changed", retryable: false }, 409);
      }
      if (handled.reason === "gathering_rsvp" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const command = gatheringRsvpCommand(input.text);
        const current = rt && memberId && command && handled.replies.length === 1 && await rt.scoped(tx =>
          gatheringRsvpReplyCurrent(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }, command,
            { id: `in:${input.channel}:${input.messageId}`, at: input.receivedAt }, this.clock.now()));
        if (!current) return json({ error: "turn_gathering_rsvp_changed", retryable: false }, 409);
      }
      if (handled.reason === "gathering_followup" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const command = gatheringFollowupCommand(input.text);
        const current = rt && memberId && command && handled.replies.length === 1 && await rt.scoped(tx =>
          gatheringFollowupReplyCurrent(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }, command,
            { id: `in:${input.channel}:${input.messageId}`, at: input.receivedAt }, this.clock.now(), this.hashKey, handled.replies[0]!));
        if (!current) return json({ error: "turn_gathering_followup_changed", retryable: false }, 409);
      }
      if (handled.reason === "inbox_updates" && handled.replies.length && !await this.threadUpdatesReplyCurrent(input, handled)) {
        return json({error: "turn_inbox_updates_changed", retryable: false}, 409);
      }
      if (handled.reason === "standing_intents" && handled.replies.length) {
        const rt = handled.app && handled.memberId ? await this.runtimeOfMember(handled.app, handled.memberId) : undefined;
        const e164 = normalizePhone(input.from);
        const binding = rt && e164 && await this.accounts.activeMembership(rt.app, { e164, personId: null });
        if (!standingIntentReplayAllowed(!!binding && binding.membership.memberId === handled.memberId)) return json({error: "turn_intent_account_changed", retryable: false}, 409);
      }
      if (handled.reason === "cofounder_intent" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const live = rt && memberId && await rt.scoped(tx => this.cofounderIntentOwner(tx, rt, memberId, input.from));
        if (!live) return json({error: "turn_intent_account_changed", retryable: false}, 409);
      }
      if (handled.reason === "career_candidate_search" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && isCareerDomain(handled.app) && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const command = careerSearchCommand(input.text);
        const gigCommand = command ? undefined : careerGigSearchCommand(input.text);
        const current = rt && memberId && (command || gigCommand) && handled.replies.length === 1 && await rt.scoped(tx =>
          command
            ? careerSearchReplyCurrent(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }, command, handled.replies[0]!, this.clock.now())
            : careerGigSearchReplyCurrent(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }, gigCommand!, handled.replies[0]!, this.clock.now()));
        if (!current) return json({error: "turn_career_search_changed", retryable: false}, 409);
      }
      if (handled.reason === "travel_presence" && handled.replies.length) {
        const rt = handled.app && handled.memberId ? await this.runtimeOfMember(handled.app, handled.memberId) : undefined;
        const memberId = handled.memberId;
        const authorized = rt && memberId && await rt.scoped(tx => travelOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }));
        if (!authorized) return json({error: "turn_travel_account_changed", retryable: false}, 409);
      }
      if (handled.reason === "participation_controls" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const binding = rt && memberId && await rt.scoped(tx => memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }));
        if (!binding || !binding.member) return json({error: "turn_participation_account_changed", retryable: false}, 409);
      }
      if (handled.reason === "member_vouch" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const binding = rt && memberId && await rt.scoped(tx => memberCommandOwner(tx, this.accountsFor(tx), { app: rt.app, memberId, e164: input.from }));
        if (!binding || !binding.member) return json({ error: "turn_vouch_account_changed", retryable: false }, 409);
      }
      if (handled.reason === "membership_status" && handled.replyKind === "reply" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app === "ntwrk" && memberId ? await this.runtimeOfMember("ntwrk", memberId) : undefined;
        const current = rt && memberId ? await rt.readState(net => rt.scoped(tx =>
          this.membershipReply(tx, rt, memberId, input.from, input.text, net.matchingEnabled()))) : undefined;
        if (!current || handled.replies.length !== 1 || handled.replies[0] !== current)
          return json({ error: "turn_membership_changed", retryable: false }, 409);
      }
      if (handled.reason === "join_asked" && handled.replyKind === "reply" && handled.app && handled.replies.length && memberQuestion(input.text)) {
        const current = await admission(handled.app);
        const joined = current.person && await this.people.getMembership(current.person.id, handled.app);
        if (!current.allowed || (current.age !== undefined && !canJoinApp(current.age, this.apps[handled.app])) || joined?.state === "active")
          return json({ error: "turn_onboarding_changed", retryable: false }, 409);
      }
      if (handled.reason === "solo_events" && handled.replies.length) {
        const rt = handled.app && handled.memberId ? await this.runtimeOfMember(handled.app, handled.memberId) : undefined;
        const memberId = handled.memberId;
        const period = soloConciergeRequest(input.text);
        const useFallback = this.externalFallbackEnabled() ? this.fallback : undefined;
        const live = rt && memberId && period && await rt.readState(n => n.exportState().members.find(m => m.id === memberId)?.learned.area)
          .then(statedArea => rt.scoped(tx => soloConciergeReply(
          tx,
          this.accountsFor(tx),
          { app: rt.app, memberId, e164: input.from },
          period,
          this.clock.now(),
          input.receivedAt,
          useFallback,
          { replay: true, statedArea, excludeMessageId: `sys:in:${input.channel}:${input.messageId}` },
        ))).catch(() => null);
        if (live === null) return json({error: "concierge_unavailable", retryable: true}, 503);
        const available = typeof live === "object" && live !== null;
        if (!soloReplyReplayAllowed(available, available && handled.replies.length === 1 && handled.replies[0] === live.body)) {
          return json({error: "turn_concierge_changed", retryable: false}, 409);
        }
      }
      if (handled.reason === "profile_fact_edit" && handled.replies.length && !await this.profileFactReplyCurrent(input, handled)) {
        return json({error: "turn_profile_fact_changed", retryable: false}, 409);
      }
      if (handled.reason === "member_invitation" && handled.replies.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const links = rt ? handled.replies.flatMap(body => body.split(/\s+/)).filter(link => isMemberInvitationLink(rt.app, link)) : [];
        const hash = rt && links.length === 1 ? memberInvitationHash(this.hashKey, rt.app.id, links[0]!.slice(-43)) : undefined;
        const current = rt && memberId && hash && await rt.scoped(async tx => {
          const referral = await findMemberInvitation(tx, rt.app.id, hash, this.clock.now());
          return referral?.inviterMemberId === memberId && await this.invitationOwner(tx, rt.app, memberId, input.from);
        });
        if (!current) return json({error: "turn_invitation_changed", retryable: false}, 409);
      }
      if (handled.replyIds?.some(id => id.startsWith("invite-vouch:"))) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const current = rt && memberId && await rt.scoped(async tx => {
          if (!await this.invitationOwner(tx, rt.app, memberId, input.from)) return false;
          if (handled.reason === "member_invitation_delivery") return this.expectedInvitationReplyCurrent(tx, rt, memberId, input.text, handled.replies);
          if (handled.reason !== "member_invitation_review") return true;
          const body = handled.replies[0];
          const reference = body?.match(/ CHECK INVITE (mir_[0-9a-f]{32})\.$/)?.[1];
          return handled.replies.length === 1 && !!reference && body === this.copyOf(rt.app).inviteInReview(reference)
            && await memberInvitationReviewStatus(tx, rt.app.id, reference, memberId, this.clock.now()) === "pending";
        });
        if (!current) {
          return json({error: "turn_invitation_changed", retryable: false}, 409);
        }
      }
      if (handled.replyIds?.some(id => id.startsWith("home-help:"))) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        if (!rt || !memberId || !await rt.scoped(tx => this.homeHelpSender(tx, rt, memberId, input.from))) {
          return json({error: "turn_home_help_changed", retryable: false}, 409);
        }
      }
      if (handled.replyIds?.some(id => id.startsWith("home-help-consent-reply:"))) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        if (!rt || !memberId || !await rt.scoped(tx => boundedHomeHelpSenderCurrent(this.accountsFor(tx), rt.app, { memberId, e164: input.from }))) {
          return json({error: "turn_home_help_changed", retryable: false}, 409);
        }
      }
      const invitationNotices = handled.replyIds?.filter(id => id.startsWith("invite-notice:")) ?? [];
      if (invitationNotices.length) {
        const memberId = handled.memberId;
        const rt = handled.app && memberId ? await this.runtimeOfMember(handled.app, memberId) : undefined;
        const current = rt && memberId && await rt.scoped(async tx => {
          if (!await this.invitationOwner(tx, rt.app, memberId, input.from)) return false;
          for (const id of invitationNotices) if (!await rt.invitationNoticeAdmission(tx, id, memberId)) return false;
          return true;
        });
        if (!current) return json({error: "turn_invitation_notice_changed", retryable: false}, 409);
      }
      if (handled.reason === "onboarding_asked") {
        const current = await admission(handled.app ?? undefined);
        if (!current.allowed || current.age !== undefined) return json({error: "turn_onboarding_changed", retryable: false}, 409);
      }
      if (handled.app && handled.replies.length) {
        const number = await admission(handled.app);
        if (!storedReplyAdmitted(handled.replyKind !== "compliance", number.optedOut, number.held, number.banned)) {
          return json({error: "turn_context_changed", retryable: false}, 409);
        }
      }
      if (handled.app) await (handled.memberId ? await this.runtimeOfMember(handled.app, handled.memberId) : this.runtimeFor(handled.app))?.projectNotifications();
      return turnJson(handled);
    }
    return json(result.body, result.status);
  }

  /** Purpose-scoped proof of a successful per-item preview by this actual reviewer. */
  private photoReviewProof(item:PhotoRelayItem,reviewer:string,until:number):string {
    const {id,app,photoId,sha256,bytes,contentType,threadId,senderPersonId,recipientPersonId,senderMemberId,recipientMemberId,consentId,consentedAt,expiresAt,policyVersion,policyNotice,notice}=item;
    return keyedHash(this.hashKey,`photo-review:${JSON.stringify({reviewer,until,id,app:publicAppId(app),photoId,sha256,bytes,contentType,threadId,senderPersonId,recipientPersonId,senderMemberId,recipientMemberId,consentId,consentedAt,expiresAt,policyVersion,policyNotice,notice})}`);
  }
  private validPhotoReview(item:PhotoRelayItem,reviewer:string,value:unknown):boolean {
    if(typeof value!=="string" || !/^[1-9]\d{0,15}\.[a-f0-9]{64}$/.test(value))return false;
    const [raw,proof]=value.split("."),until=Number(raw);
    return Number.isSafeInteger(until) && until>this.clock.now() && until<=item.expiresAt && safeEqual(proof!,this.photoReviewProof(item,reviewer,until));
  }

  // ------------------------------------------------------------------ HTTP
  /** The HTTP handler: the inbound webhooks and the staff API. The public API is publicFetch (its own port). */
  fetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === calendarOwnerPath && this.calendarScheduling) return this.calendarScheduling.ownerProof(req, input => this.calendarSchedulingOwner(input));
    if (url.pathname === LEARNING_CONSENT_CONTEXT_PATH) return learningConsentContextEndpoint({ sql: this.sql, now: () => this.clock.now(), secret: this.env.SERVICE_TURN_SECRET, routePolicy: this.routePolicy, reviewEnabled: !!this.suggestionIdentity }, req);
    if (url.pathname === PROFILE_REVIEW_WITHDRAWAL_PATH) {
      const resolver = this.suggestionWithdrawalOwner;
      const current = () => Number.isSafeInteger(this.clock.now()) && !!this.routePolicy && this.clock.now() < this.routePolicy.admitUntil;
      if (!resolver || !current()) return json({ error: "cleanup_unavailable" }, 503);
      return profileSuggestionWithdrawalEndpoint(req, {
        secret: this.env.SERVICE_TURN_SECRET ?? "", now: () => this.clock.now(), valid: current,
        resolveWithdrawalOwner: resolver,
        applyOwnerWithdrawal: async (owner, request, proof, fence) => {
          let currentProof = proof;
          const valid = () => fence() && current() && this.clock.now() >= currentProof.issuedAt && this.clock.now() < currentProof.expiresAt;
          const withdrawalStore = new ProfileSuggestions(this.sql, async () => false, async (who, tx) => {
            if (!valid()) return false;
            const [turn] = await tx`select network_authority from platform.inbound where id=${`msg:${proof.channel}:${proof.messageId}`} and status='done'`;
            if (!turn || !routeEnvelopeAllowed(this.routePolicy, turn.network_authority, this.clock.now())) return false;
            const response = await resolver(request, proof.requestSha256);
            const refreshed = parseProfileReviewWithdrawalProof(response, request, proof.requestSha256, this.clock.now());
            if (!refreshed || !valid() || refreshed.cutoffAt !== proof.cutoffAt
              || refreshed.channel !== proof.channel || refreshed.messageId !== proof.messageId || refreshed.commandSha256 !== proof.commandSha256
              || refreshed.userId !== proof.userId || refreshed.organizationId !== proof.organizationId || refreshed.chatId !== proof.chatId
              || who.personId !== refreshed.personId || who.app !== refreshed.app || who.userId !== refreshed.userId
              || who.organizationId !== refreshed.organizationId || who.chatId !== refreshed.chatId) return false;
            currentProof = refreshed;
            return valid() && routeEnvelopeAllowed(this.routePolicy, turn.network_authority, this.clock.now());
          }, { now: () => this.clock.now(), valid });
          return withdrawalStore.applyOwnerWithdrawal(owner, request, proof, valid);
        },
      });
    }
    if (url.pathname === PROFILE_REVIEW_DISCONNECT_PATH) {
      const resolver = this.suggestionRevokedOwner;
      const current = () => Number.isSafeInteger(this.clock.now()) && !!this.routePolicy && this.clock.now() < this.routePolicy.admitUntil;
      if (!resolver || !current()) return json({ error: "cleanup_unavailable" }, 503);
      return profileSuggestionDisconnectEndpoint(req, {
        secret: this.env.SERVICE_TURN_SECRET ?? "", now: () => this.clock.now(), valid: current,
        resolveRevokedOwner: resolver,
        applyRevokedConnection: async (owner, request, proof, fence) => {
          let currentProof = proof;
          const valid = () => fence() && current() && this.clock.now() >= currentProof.issuedAt && this.clock.now() < currentProof.expiresAt;
          const revokedStore = new ProfileSuggestions(this.sql, async () => false, async (who) => {
            if (!valid()) return false;
            const response = await resolver(request, proof.requestSha256);
            const refreshed = parseProfileReviewDisconnectProof(response, request, proof.requestSha256, this.clock.now());
            if (!refreshed || !valid() || refreshed.revokedAt !== proof.revokedAt
              || refreshed.userId !== proof.userId || refreshed.organizationId !== proof.organizationId || refreshed.chatId !== proof.chatId
              || who.personId !== refreshed.personId || who.app !== refreshed.app || who.userId !== refreshed.userId
              || who.organizationId !== refreshed.organizationId || who.chatId !== refreshed.chatId) return false;
            currentProof = refreshed;
            return valid();
          }, { now: () => this.clock.now(), valid });
          return revokedStore.applyRevokedConnection(owner, request, proof, valid);
        },
      });
    }
    if (url.pathname.startsWith(SUGGESTION_PATH)) return profileSuggestionEndpoint({ sql: this.sql, now: () => this.clock.now(), secret: this.env.SERVICE_TURN_SECRET, routePolicy: this.routePolicy, resolveIdentity: this.suggestionIdentity, authorizeSource: this.suggestionAuthorization }, req);
    if ([TURN_PATH, TURN_RECEIPT_PATH, SET_STATE_PATH, SIGNALS_PATH, UPDATES_PATH].includes(url.pathname)) return this.sharedTurn(req);
    if (isGtmBridgePath(url.pathname)) {
      return handleGtmBridgeRequest({
        sql: this.sql,
        env: this.env,
        now: () => this.clock.now(),
        phoneHash: e164 => this.phoneKey(e164),
        recentSupplyGapSignals: () => this.getRecentSupplyGapSignals(),
      }, req);
    }
    if (url.pathname === RELAY_PATH) return relayEndpoint({ sql: this.sql, clock: this.clock, secret: this.env.SERVICE_TURN_SECRET, routePolicy: this.routePolicy, accounts: this.accounts, photoRequest: input => this.photoRelayFlow.relay(input), runtimeFor: app => this.runtimeFor(app), runtimeOfMember: (app, memberId) => this.runtimeOfMember(app, memberId), hookFor: this.relayHookFor }, req);
    let path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === LUMA_WEBHOOK_PATH) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        return await this.lumaWebhook(req);
      }
      if (path === WORK_EMAIL_WEBHOOK_PATH) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        return await this.workEmailWebhook(req);
      }
      if (path === STRIPE_IDENTITY_WEBHOOK_PATH) {
        const res = await handleStripeIdentityHttpRequest(req, {
          store: this.stripeIdentityStore,
          authenticateSession: async () => undefined,
          env: this.env,
          now: () => this.clock.now(),
          fetchFn: this.stripeIdentityFetch,
        });
        if (res) return res;
      }
      if (path === WEBHOOK_PATH || path.startsWith(`${WEBHOOK_PATH}/`)) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        const appPart = path.slice(WEBHOOK_PATH.length + 1);
        if (!appPart) return this.webhook(req, this.secret);
        if (!isAppId(appPart)) return json({ ok: false, error: "not_found" }, 404);
        return this.webhook(req, this.secrets[appPart], appPart);
      }
      // The network: /apps/:app/... or ?app= (and ?city=); default The Network.
      let app: AppId = "ntwrk";
      const scoped = path.match(/^\/apps\/([^/]+)(\/.*)?$/);
      const named = scoped ? scoped[1]! : url.searchParams.get("app");
      if (named !== null) {
        if (!isAppId(named)) return json({ ok: false, error: "unknown_app" }, 404);
        app = named;
      }
      if (scoped) path = scoped[2] ?? "/";
      const rt = this.runtimeFor(app, url.searchParams.get("city") ?? undefined) ?? (named === null ? this.main : undefined);
      if (!rt) return json({ ok: false, error: "no_network" }, 404);
      const auth = this.tokens.size ? authenticate(req, { tokens: this.tokens }) : { status: 401 as const, error: "no staff tokens configured (NETWORK_SERVICE_TOKENS)" };
      if (!("user" in auth)) return json({ ok: false, error: auth.error }, auth.status);
      const { user, actor } = this.reviewerOfRecord(req, auth.user);
      const consoleStep = serviceStaffStep(req.method, path);
      if (consoleStep && !staffStepActorAccepted(this.consoleToken !== undefined, consoleStep, actor)) {
        return json({ ok: false, code: "named_reviewer_required", error: `${consoleStep} needs the console token with the signed-in person in X-Network-Staff-Id` }, 403);
      }
      if (consoleStep && !staffStepAdmitted(consoleStep, rt.app.id, [...rolesFor(user, rt.app.id, "real")], globalRolesFor(user))) {
        return json({ ok: false, code: "forbidden", error: `${consoleStep} needs ${["admin", ...staffStepRoles(consoleStep)].join(" or ")} for ${rt.app.id}` }, 403);
      }
      const need = (roles: StaffRole[]) => (allowed(user, roles, rt.app.id, "real") ? undefined : json({ ok: false, code: "forbidden", error: `needs role ${roles.map(r => `${r}@${rt.app.id}`).join(" or ")}` }, 403));
      const gatheringRead = path.match(/^\/gatherings\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/(roster|priority)$/);
      if (scoped && gatheringRead) {
        if (!isAppId(rt.app.id) || !isCity(rt.city)) return json({ ok: false, error: "not_found" }, 404);
        const no = need(["admin"]); if (no) return no;
        if (req.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
        const rev = url.searchParams.get("revision") ?? "";
        const revision = Number(rev);
        if (!/^[1-9][0-9]*$/.test(rev) || revision > 2_147_483_647) return json({ ok: false, error: "invalid_revision" }, 400);
        const id = gatheringRead[1]!;
        const key = { id, revision };
        const priority = gatheringRead[2] === "priority";
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles,
          action: priority ? "read_gathering_priority" : "read_gathering_roster", targetId: id, mode: "real", ok: true, app: rt.app.id });
        const items = priority ? await readGatheringInvitees(rt, tx => this.accountsFor(tx), key, () => this.clock.now())
          : await rt.scoped(tx => gatheringRsvpRoster(tx, this.accountsFor(tx), rt.app, key, this.clock.now()));
        return items ? json({ ok: true, items }) : json({ ok: false, error: "not_found" }, 404);
      }
      if (scoped) {
        const gatherings = await handleMonthlyGatherings(req, path, { app: rt.app.id, city: rt.city, staff: user,
          now: () => this.clock.now(), scoped: run => rt.scoped(run) });
        if (gatherings) return gatherings;
        const invitationReview = await handleMonthlyGatheringInvitationReview(req, path, {
          app: rt.app, city: rt.city, staff: user, now: () => this.clock.now(), scoped: run => rt.scoped(run),
          withRecommendation: async run => await rt.readState(net => run((tx, key, capacity) => {
            const now = this.clock.now();
            const ranked = rankGatheringInvitees(net.gatheringPriorityEvidence(now));
            return eligibleGatheringInvitees(tx, this.accountsFor(tx), rt.app, key, ranked, capacity, now, rt.city);
          })),
        });
        if (invitationReview) return invitationReview;
        const grouping = await handleMonthlyGatheringGrouping(req, path, {
          app: rt.app, city: rt.city, staff: user, now: () => this.clock.now(), scoped: run => rt.scoped(run),
          accountsFor: tx => this.accountsFor(tx),
          withGroupingEvidence: async run => await rt.readState(net => run((ids, now) => net.gatheringGroupingEvidence(ids, now))),
        });
        if (grouping) return grouping;
      }
      const memberRelGet = path.match(/^\/members\/([^/]+)\/reliability$/);
      if (req.method === "GET" && memberRelGet) {
        const no = need(["admin", "safety", "reviewer"]); if (no) return no;
        let memberId: string;
        try { memberId = decodeURIComponent(memberRelGet[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        if (!memberId || memberId.length > 200) return json({ ok: false, error: "invalid_id" }, 400);
        const status = await this.memberReliabilityStatus(rt, memberId as MemberId);
        return status ? json({ ok: true, memberId, reliability: status }) : json({ ok: false, error: "unknown_member" }, 404);
      }
      if (req.method === "GET" && path === "/vouching/status") {
        const no = need(["admin", "safety", "reviewer", "analyst"]); if (no) return no;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_vouching_status", mode: "real", ok: true, app: rt.app.id });
        return json({ ok: true, policy: this.vouching.policySummary(), stats: await this.vouching.cohortStats() });
      }
      if (req.method === "POST" && path === "/vouching/seed") {
        const no = need(["admin"]); if (no) return no;
        const b = (await body(req) ?? {}) as Record<string, unknown>;
        let personId: string | undefined;
        if (typeof b.memberId === "string" && b.memberId.trim()) {
          personId = await this.personOfMember(rt, b.memberId.trim() as MemberId);
        } else if (typeof b.phone === "string") {
          const e164 = normalizePhone(b.phone);
          if (e164) personId = (await this.accounts.personFor(e164))?.id;
        }
        if (!personId) return json({ ok: false, error: "member_not_found" }, 404);
        const allowance = typeof b.allowance === "number" && Number.isInteger(b.allowance) && b.allowance >= 0 && b.allowance <= 1000
          ? b.allowance
          : undefined;
        const granted = await this.vouching.grantSeedVoucher({ personId, allowance, reason: `staff:${user.id}` });
        for (const runtime of this.runtimes.values()) runtime.invalidateSnapshotCache();
        await this.audit.write({
          at: this.clock.now(), actor: user.id, roles: user.roles, action: "grant_seed_voucher",
          targetType: "member", targetId: typeof b.memberId === "string" ? b.memberId.trim() : personId,
          mode: "real", ok: true, app: rt.app.id, detail: { allowance: granted.seedAllowance },
        });
        return json({ ok: true, ...granted });
      }
      if (req.method === "POST" && path === "/vouching/revoke-abuse") {
        const no = need(["admin", "safety"]); if (no) return no;
        const b = (await body(req) ?? {}) as Record<string, unknown>;
        const targetMemberId = typeof b.memberId === "string" ? b.memberId.trim() : "";
        const reason = typeof b.reason === "string" ? b.reason.trim() : "";
        if (!targetMemberId || reason.length < 3 || reason.length > 200) {
          return json({ ok: false, error: "member_and_reason_required" }, 400);
        }
        const personId = await this.personOfMember(rt, targetMemberId as MemberId);
        if (!personId) return json({ ok: false, error: "member_not_found" }, 404);
        const report = await this.vouching.revokeForAbuse({ voucheePersonId: personId, reason });
        for (const runtime of this.runtimes.values()) runtime.invalidateSnapshotCache();
        await this.audit.write({
          at: this.clock.now(), actor: user.id, roles: user.roles, action: "revoke_vouch_abuse",
          targetType: "member", targetId: targetMemberId, mode: "real", ok: true, app: rt.app.id,
          detail: {
            revokedIncoming: report.revokedIncomingVouchIds.length,
            revokedOutgoing: report.revokedOutgoingVouchIds.length,
            penalizedVouchers: report.penalizedVoucherIds.length,
            suspendedVouchers: report.suspendedVoucherIds.length,
          },
        });
        return json({ ok: true, report });
      }
      if (req.method === "GET" && path === "/health") {
        const no = need(["admin", "reviewer", "safety", "analyst"]); if (no) return no;
        return json(await this.health(rt, user));
      }
      if (req.method === "GET" && path === "/review") {
        const no = need(["reviewer", "safety"]); if (no) return no;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_review_queue", mode: "real", ok: true, app: rt.app.id });
        return json({ ok: true, network: rt.id, items: await this.reviewQueue(rt) });
      }
      if (req.method === "GET" && path === "/review/judged") {
        const seen = url.searchParams.get("since");
        if (seen !== null && !/^\d{1,15}$/.test(seen)) return json({ ok: false, error: "invalid_since" }, 400);
        const now = this.clock.now();
        const since = Math.max(seen === null ? 0 : Number(seen), now - 7 * DAY);
        await this.audit.write({ at: now, actor: user.id, roles: user.roles, action: "read_review_judged", mode: "real", ok: true, app: rt.app.id, detail: { since } });
        return json({ ok: true, network: rt.id, since, items: await this.reviewJudged(rt, since) });
      }
      const judgedPath = path.match(/^\/review\/judged\/([^/]+)\/(\d{1,9})$/);
      if (req.method === "GET" && judgedPath) {
        let id: string;
        try { id = decodeURIComponent(judgedPath[1]!); } catch { return json({ ok: false, error: "invalid_review" }, 400); }
        if (id.length > 200) return json({ ok: false, error: "invalid_review" }, 400);
        const revision = Number(judgedPath[2]);
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_review_judgment", mode: "real", ok: true,
          app: rt.app.id, targetType: "opportunity", targetId: id, detail: { revision } });
        const items = await this.reviewJudgment(rt, id, revision);
        return items.length ? json({ ok: true, network: rt.id, items }) : json({ ok: false, error: "judgment_not_found" }, 404);
      }
      const planPreviewPath = path.match(/^\/review\/([^/]+)\/plan$/);
      if (req.method === "GET" && planPreviewPath) {
        const no = need(["reviewer", "safety"]); if (no) return no;
        let id: string;
        try { id = decodeURIComponent(planPreviewPath[1]!); } catch { return json({ ok: false, error: "invalid_review" }, 400); }
        const seen = url.searchParams.get("revision");
        const revision = seen !== null && /^\d+$/.test(seen) ? Number(seen) : NaN;
        if (id.length > 200 || !Number.isSafeInteger(revision)) return json({ ok: false, error: "invalid_review" }, 400);
        const now = this.clock.now();
        await this.audit.write({ at: now, actor: user.id, roles: user.roles, action: "read_review_plan", mode: "real", ok: true,
          app: rt.app.id, targetType: "opportunity", targetId: id, detail: { revision } });
        const preview = await rt.readState(net => net.reviewPlanPreview(id, revision));
        return preview ? json({ ok: true, preview: { app: rt.app.id, ...preview } }) : json({ ok: false, error: "preview_unavailable" }, 404);
      }
      const probePreviewPath = path.match(/^\/review\/([^/]+)\/probes$/);
      if (req.method === "GET" && probePreviewPath) {
        const no = need(["reviewer", "safety"]); if (no) return no;
        let id: string;
        try { id = decodeURIComponent(probePreviewPath[1]!); } catch { return json({ ok: false, error: "invalid_review" }, 400); }
        const seen = url.searchParams.get("revision");
        const revision = seen !== null && /^\d+$/.test(seen) ? Number(seen) : NaN;
        if (id.length > 200 || !Number.isSafeInteger(revision)) return json({ ok: false, error: "invalid_review" }, 400);
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_review_probes", mode: "real", ok: true,
          app: rt.app.id, targetType: "opportunity", targetId: id, detail: { revision } });
        const preview = await rt.readState(net => net.reviewProbePreview(id, revision));
        return preview ? json({ ok: true, preview: { app: rt.app.id, ...preview } }) : json({ ok: false, error: "preview_unavailable" }, 404);
      }
      const privacy = await handlePrivacyStaff(this, req, path, user); if (privacy) return privacy;
      if (path === "/holds") {
        // Numbers on hold (they may have a new owner): staff for every app decide (GET lists, POST decides).
        if (!hasEverywhere(user, "admin")) return json({ ok: false, code: "forbidden", error: "needs role admin@*" }, 403);
        if (req.method === "GET") return json({ ok: true, holds: (await this.accounts.heldPhones()).map(h => ({ phone: maskPhone(h.e164), hold: h.hold, lastSeenAt: h.lastSeenAt })) });
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        const b = await body(req) as Record<string, any> | undefined;
        const e164 = normalizePhone(b?.phone);
        if (!e164 || (b?.decision !== "same_owner" && b?.decision !== "new_owner")) return json({ ok: false, error: "phone_and_decision_required" }, 400);
        const target = this.phoneKey(e164).slice(0, 16);
        return result(await this.auditedRun({ actor: user.id, roles: user.roles, action: "safety", targetType: "member", targetId: target, mode: "real" },
          { safety: "phone_hold", decision: b.decision },
          async () => (await this.accounts.clearHold(e164, b.decision)) ? { ok: true } : { ok: false, reason: "not_held" }));
      }
      if (req.method === "GET" && path === "/safety/reports") {
        const no = need(["safety"]); if (no) return no;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_safety_reports", mode: "real", ok: true, app: rt.app.id });
        return json({ ok: true, network: rt.id, reports: await this.safetyReports(rt) });
      }
      if (path === "/safety/home-help" || path.startsWith("/safety/home-help/")) {
        const homeHelp = await handleBoundedHomeHelpStaff({
          store: new BoundedHomeHelp(this.homeHelpAuthority(user), () => this.clock.now()),
          transaction: (_app, fn) => rt.scoped(fn), writeAudit: writeBoundedHomeHelpStaffAudit, now: () => this.clock.now(),
          stageConsent: (tx, key) => this.homeHelpConsent().stage(tx, key),
        }, req, { app: rt.app.id, path, user });
        if (homeHelp) return homeHelp;
      }
      if (path === "/review/member-invitations") {
        const at = this.clock.now();
        if (req.method === "GET") {
          const reviews = await rt.scoped(tx => staffInvitationReviewQueue(tx, rt.app.id, user, at));
          return reviews ? json({ ok: true, reviews }) : json({ error: "forbidden" }, 403);
        }
        if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
        const data = await body(req) as Record<string, unknown> | undefined;
        const id = data?.id, decision = data?.decision;
        if (typeof id !== "string" || (decision !== "approve" && decision !== "deny")) return json({ error: "invalid_invitation_decision" }, 400);
        const resolved = await rt.scoped(tx => staffDecideInvitationReview(tx, rt.app.id, id, decision, user, at));
        if (resolved === "forbidden") return json({ error: "forbidden" }, 403);
        return resolved === "decided" ? json({ ok: true }) : json({ error: "invitation_review_unavailable" }, 409);
      }
      const signalReview = await handleAgentSignalReview(req, path, { app: rt.app.id, user, now: () => this.clock.now(), scoped: run => rt.scoped(run),
        openCases: ids => rt.readState(n => new Map(n.safetyCases().filter(c => c.status !== "closed" && ids.includes(c.memberId)).map(c => [c.memberId as string, c.id]))),
        ageInDoubt: ids => rt.readState(n => new Set(ids.filter(id => n.ageInDoubt(id as MemberId)))) });
      if (signalReview) return signalReview;
      if (req.method === "GET" && (path === "/staff/relay/held" || path === "/relay/held")) {
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_relay_held", mode: "real", ok: true, app: rt.app.id });
        const selected = (await this.photoRelay.held(rt.app.id)).filter(p=>p.threadId && p.app===rt.app.id);
        return json({ ok: true, network: rt.id, items: selected.map(p => ({ id: p.id, itemId: p.id, app: p.app, kind: "photo", memberId: p.senderMemberId, from: p.senderMemberId, reasons: ["photo:review"], createdAt: p.createdAt, deadline: p.deadline })) });
      }
      const relayPhotoPreview=path.match(/^\/(?:staff\/)?relay\/(pri_[a-zA-Z0-9_-]+)\/photo$/);
      if (req.method==="GET" && relayPhotoPreview) {
        await this.audit.write({at:this.clock.now(),actor:user.id,roles:user.roles,action:"read_relay_photo",targetId:relayPhotoPreview[1]!,mode:"real",ok:true,app:rt.app.id,detail:{phase:"requested"}});
        const selected=await this.photoRelay.item(relayPhotoPreview[1]!);
        let media:Awaited<ReturnType<PhotoRelayService["reviewBytes"]>>;
        try {media=selected?.app===rt.app.id?await this.photoRelay.reviewBytes(selected.id,{id:user.id,roles:user.roles}):undefined;}
        catch(error){
          await this.audit.write({at:this.clock.now(),actor:user.id,roles:user.roles,action:"read_relay_photo",targetId:relayPhotoPreview[1]!,mode:"real",ok:false,app:rt.app.id,detail:{phase:"result"}});
          throw error;
        }
        await this.audit.write({at:this.clock.now(),actor:user.id,roles:user.roles,action:"read_relay_photo",targetId:relayPhotoPreview[1]!,mode:"real",ok:!!media,app:rt.app.id,detail:{phase:"result"}});
        const until=selected?Math.min(selected.expiresAt,this.clock.now()+5*60_000):0;
        return media && selected && until>this.clock.now()?new Response(new Uint8Array(media.bytes).buffer,{headers:{"content-type":media.contentType,"cache-control":"no-store","x-content-type-options":"nosniff",
          "x-network-photo-review-token":`${until}.${this.photoReviewProof(selected,user.id,until)}`}}):json({ok:false,reason:"photo_unavailable"},403);
      }
      if (path === "/queue/leak-review" || path.startsWith("/queue/leak-review/")) {
        const no = need(["safety"]); if (no) return no;
        const queue = rt.adapter instanceof BlooioAdapter ? rt.adapter.queue : undefined;
        if (!queue) return json({ ok: false, error: "no_queue" }, 404);
        if (req.method === "GET" && path === "/queue/leak-review") {
          await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_leak_review", mode: "real", ok: true, app: rt.app.id });
          const rows = await queue.parkedLeaks();
          const doubt = await rt.readState(n => new Set(rows.filter(r => r.memberId && n.ageInDoubt(r.memberId as MemberId)).map(r => r.id)));
          return json({ ok: true, network: rt.id, items: rows.map(r => ({ id: r.id, kind: r.kind, ...(r.memberId ? { memberId: r.memberId } : {}), ...(r.to ? { to: maskPhone(r.to) } : {}),
            reasons: r.reasons, createdAt: r.createdAt, ...(doubt.has(r.id) ? { minor: true } : r.text ? { text: r.text } : {}) })) });
        }
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        let id: string;
        try { id = decodeURIComponent(path.slice("/queue/leak-review/".length)); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const b = (await body(req) ?? {}) as Record<string, any>;
        const note = typeof b.reason === "string" ? b.reason : typeof b.note === "string" ? b.note : undefined;
        if (!id || id.length > 300 || (b.decision !== "release" && b.decision !== "drop") || (note !== undefined && note.length > 2000)) return json({ ok: false, error: "invalid_leak_decision" }, 400);
        if (note === undefined || note.trim().length < 5) return json({ ok: false, reason: "reason_required" }, 409);
        return result(await this.auditedRun({ actor: user.id, roles: user.roles, action: b.decision === "release" ? "leak_release" : "leak_drop", targetId: id, mode: "real", app: rt.app.id, reason: note }, {}, async () => {
          const parked = (await queue.parkedLeaks(1000)).find(r => r.id === id);
          if (!parked) return { ok: false, reason: "not_parked" };
          if (b.decision === "release" && parked.memberId && await rt.readState(n => n.ageInDoubt(parked.memberId as MemberId))) return { ok: false, reason: "minor" };
          const change = await queue.decideLeak(id, b.decision, user.id);
          if (change?.memberId) await rt.storeStatuses([{ id: change.id, status: change.status }]);
          if (change && b.decision === "release") await rt.deliver();
          return change ? { ok: true } : { ok: false, reason: "not_parked" };
        }));
      }
      if (path === "/ops/turns") {
        if (req.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_turn_watch", mode: "real", ok: true, app: rt.app.id });
        return json({ ok: true, ...await turnWatchMetrics(this.sql, this.clock.now()) });
      }
      if (path === "/ops/cities") {
        if (req.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
        const city = url.searchParams.get("city")?.trim() || undefined;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_city_ops", mode: "real", ok: true, app: rt.app.id, ...(city ? { detail: { city } } : {}) });
        return json({ ok: true, cities: await this.meetup.cityReadinessSnapshot(city) });
      }
      if (path === "/ops/unmet-asks") {
        if (req.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
        const no = need(["admin", "analyst", "reviewer"]); if (no) return no;
        const rawDays = Number(url.searchParams.get("days") ?? 14);
        const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(90, Math.round(rawDays))) : 14;
        const cityFilter = url.searchParams.get("city")?.trim().toLowerCase() || undefined;
        const since = new Date(this.clock.now() - days * DAY);
        type UnmetAskRow = { app_id: string; city: string; category: string; topic: string; reason: string; asks: number; unique_members: number; last_seen: Date };
        const seenApps = new Set<AppId>();
        const appRuntimes: NetworkRuntime[] = [];
        for (const runtime of this.runtimes.values()) {
          if (seenApps.has(runtime.app.id)) continue;
          if (!allowed(user, ["admin", "analyst", "reviewer"], runtime.app.id, "real")) continue;
          seenApps.add(runtime.app.id);
          appRuntimes.push(runtime);
        }
        const perAppRows = await Promise.all(appRuntimes.map(runtime => runtime.scoped(tx => tx<UnmetAskRow[]>`
          select app_id,
                 coalesce(payload->>'city', 'unknown') as city,
                 coalesce(payload->>'category', 'unknown') as category,
                 coalesce(payload->>'topic', 'unspecified') as topic,
                 coalesce(payload->>'reason', 'unmet') as reason,
                 count(*)::int as asks,
                 count(distinct coalesce(nullif(actor_id, ''), nullif(object_id, ''), nullif(payload->>'memberId', '')))::int as unique_members,
                 max(at) as last_seen
          from network.events
          where app_id = ${runtime.app.id}
            and type = 'unmet_ask'
            and at >= ${since}
            and (${cityFilter ?? null}::text is null or lower(coalesce(payload->>'city', '')) = ${cityFilter ?? ""})
          group by app_id, payload->>'city', payload->>'category', payload->>'topic', payload->>'reason'
          order by asks desc, last_seen desc
          limit 50`)));
        const rows = perAppRows.flat()
          .sort((a, b) => (b.asks - a.asks) || (new Date(b.last_seen).getTime() - new Date(a.last_seen).getTime()))
          .slice(0, 50);
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_unmet_asks", mode: "real", ok: true, app: rt.app.id, detail: { days, ...(cityFilter ? { city: cityFilter } : {}) } });
        return json({
          ok: true,
          days,
          items: rows.map(r => ({
            app: r.app_id,
            city: r.city,
            category: r.category,
            topic: r.topic,
            reason: r.reason,
            asks: r.asks,
            uniqueMembers: r.unique_members,
            lastSeenAt: new Date(r.last_seen).toISOString(),
          })),
        });
      }
      if (path === "/internal/sourcing-demand" || path === "/ops/sourcing-demand") {
        if (req.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
        const no = need(["admin", "analyst", "reviewer"]); if (no) return no;
        const city = url.searchParams.get("city")?.trim().toLowerCase() || undefined;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_sourcing_demand", mode: "real", ok: true, app: rt.app.id, ...(city ? { detail: { city } } : {}) });
        return json({ ok: true, demand: await this.meetup.getAnonymizedSourcingDemand(city) });
      }
      if (path === "/venues") {
        if (req.method === "GET") {
          const city = url.searchParams.get("city")?.trim() || undefined;
          const rawStatus = url.searchParams.get("status")?.trim() || undefined;
          const validVenueStatuses = new Set<VenueStatus>(["active", "suspect_closed", "closed_temporary", "closed_permanent"]);
          if (rawStatus !== undefined && !validVenueStatuses.has(rawStatus as VenueStatus)) return json({ ok: false, error: "invalid_status" }, 400);
          await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_venues", mode: "real", ok: true, app: rt.app.id, detail: { ...(city ? { city } : {}), ...(rawStatus ? { status: rawStatus } : {}) } });
          return json({ ok: true, venues: await this.meetup.listVenues(city, rawStatus as VenueStatus | undefined) });
        }
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        const no = need(["admin"]); if (no) return no;
        const b = await body(req) as Record<string, unknown> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        const id = typeof b.id === "string" && b.id.trim() ? b.id.trim().slice(0, 120) : `venue-${randomUUID().slice(0, 12)}`;
        const city = typeof b.city === "string" ? b.city.trim().toLowerCase() : "";
        const name = typeof b.name === "string" ? b.name.trim().slice(0, 160) : "";
        const neighborhood = typeof b.neighborhood === "string" && b.neighborhood.trim() ? b.neighborhood.trim().slice(0, 120) : city;
        if (!city || !isCity(city) || !name) return json({ ok: false, error: "city_and_name_required" }, 400);
        const cityMeta = getCity(city);
        const isPublic = b.isPublic !== false;
        if (!isPublic) return json({ ok: false, error: "public_venue_required" }, 400);
        const rawCategory = typeof b.category === "string" && b.category.trim() ? b.category.trim() : "cafe";
        const rawPriceTier = typeof b.priceTier === "number" && b.priceTier >= 0 && b.priceTier <= 4
          ? (Math.round(b.priceTier) as VenuePriceTier)
          : 2;
        const venueRecord: VenueRecord = {
          id,
          city,
          neighborhood,
          name,
          address: typeof b.address === "string" ? b.address.trim().slice(0, 240) : "",
          lat: typeof b.lat === "number" && Number.isFinite(b.lat) ? b.lat : (cityMeta?.neighborhoods[0]?.lat ?? 40.72),
          lng: typeof b.lng === "number" && Number.isFinite(b.lng)
            ? b.lng
            : typeof b.lon === "number" && Number.isFinite(b.lon)
              ? b.lon
              : (cityMeta?.neighborhoods[0]?.lng ?? -73.99),
          public: true,
          allAges: b.allAges === true,
          ageMin: typeof b.ageMin === "number" && Number.isFinite(b.ageMin) ? Math.max(0, Math.min(21, Math.round(b.ageMin))) : (b.isBarOnly === true ? 21 : 18),
          category: rawCategory as VenueCategory,
          priceTier: rawPriceTier,
          walkInGroupCapacity: typeof b.walkInGroupCapacity === "number" && Number.isFinite(b.walkInGroupCapacity) ? Math.max(2, Math.min(40, Math.round(b.walkInGroupCapacity))) : 8,
          status: "active",
          source: typeof b.source === "string" && b.source.trim() ? (b.source.trim() as VenueRecord["source"]) : "curated",
          isBarOnly: b.isBarOnly === true,
          isAlcoholCentric: b.isAlcoholCentric === true || b.isBarOnly === true,
          alcoholOptional: b.alcoholOptional !== false && b.isBarOnly !== true,
          servesVegetarian: b.servesVegetarian !== false,
          servesVegan: b.servesVegan === true,
          wheelchairAccessible: b.wheelchairAccessible !== false,
          separateChecks: b.separateChecks !== false,
          reservationRequired: b.reservationRequired === true,
          noiseLevel: "conversational",
          liveMusicAtNight: b.liveMusicAtNight === true,
          indoor: b.indoor !== false,
          outdoor: b.outdoor === true,
          weatherSensitive: b.weatherSensitive === true,
          arrivalLandmark: typeof b.arrivalLandmark === "string" && b.arrivalLandmark.trim() ? b.arrivalLandmark.trim().slice(0, 120) : "main entrance",
          hours: [],
          closureReports: 0,
          personaPriors: {},
          lastVerifiedAt: this.clock.now(),
        };
        const saved = await this.meetup.upsertVenue(venueRecord);
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "upsert_venue", targetType: "case", targetId: saved.id, mode: "real", ok: true, app: rt.app.id, detail: { city, name } });
        return json({ ok: true, venue: saved }, 201);
      }
      const venueStatusPath = path.match(/^\/venues\/([^/]+)\/status$/);
      if (venueStatusPath) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        let venueId: string;
        try { venueId = decodeURIComponent(venueStatusPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const b = await body(req) as Record<string, unknown> | undefined;
        const status = b?.status;
        const reason = typeof b?.reason === "string" ? b.reason.trim().slice(0, 500) : undefined;
        const validVenueStatuses = new Set<VenueStatus>(["active", "suspect_closed", "closed_temporary", "closed_permanent"]);
        if (!venueId || venueId.length > 200 || typeof status !== "string" || !validVenueStatuses.has(status as VenueStatus)) {
          return json({ ok: false, error: "invalid_venue_status" }, 400);
        }
        const updated = await this.meetup.updateVenueStatus(venueId, status as VenueStatus, reason);
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "update_venue_status", targetType: "case", targetId: venueId, mode: "real", ok: !!updated, app: rt.app.id, ...(reason ? { reason } : {}), detail: { status } });
        return updated ? json({ ok: true, venue: updated.venue }) : json({ ok: false, error: "not_found" }, 404);
      }
      if (path === "/external-events") {
        if (req.method === "GET") {
          const city = url.searchParams.get("city")?.trim() || undefined;
          const rawStatus = url.searchParams.get("status")?.trim() || undefined;
          const validEventStatuses = new Set<ExternalEventStatus>(["draft", "pending_review", "published", "active", "completed", "cancelled_no_anchor", "cancelled_low_quorum", "cancelled"]);
          if (rawStatus !== undefined && !validEventStatuses.has(rawStatus as ExternalEventStatus)) return json({ ok: false, error: "invalid_status" }, 400);
          await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_external_events", mode: "real", ok: true, app: rt.app.id, detail: { ...(city ? { city } : {}), ...(rawStatus ? { status: rawStatus } : {}) } });
          return json({ ok: true, events: await this.meetup.listExternalEvents(rt.app.id, city, rawStatus as ExternalEventStatus | undefined) });
        }
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        const no = need(["admin"]); if (no) return no;
        const b = await body(req) as Record<string, unknown> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        const id = typeof b.id === "string" && b.id.trim() ? b.id.trim().slice(0, 120) : `ext_ev_${randomUUID().slice(0, 12)}`;
        const city = typeof b.city === "string" ? b.city.trim().toLowerCase() : rt.city;
        const title = typeof b.title === "string" ? b.title.trim().slice(0, 160) : "";
        const venueId = typeof b.venueId === "string" ? b.venueId.trim() : "";
        const startAt = typeof b.startAt === "number" ? b.startAt : typeof b.startIso === "string" ? Date.parse(b.startIso) : NaN;
        const endAt = typeof b.endAt === "number" ? b.endAt : typeof b.endIso === "string" ? Date.parse(b.endIso) : (Number.isFinite(startAt) ? startAt + 2 * HOUR : NaN);
        if (!city || !title || !venueId || !Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) {
          return json({ ok: false, error: "invalid_external_event" }, 400);
        }
        const platformRaw = typeof b.platform === "string" ? b.platform.trim().toLowerCase() : "luma";
        const platform = (platformRaw === "meetup" || platformRaw === "partiful" || platformRaw === "internal" ? platformRaw : "luma") as "luma" | "meetup" | "partiful" | "internal";
        const sourceRaw = typeof b.source === "string" ? b.source.trim().toLowerCase() : "host_native";
        const source = (sourceRaw === "official_api" || sourceRaw === "member_submitted_public" ? sourceRaw : "host_native") as ExternalEventSource;
        const saved = await this.meetup.upsertExternalEvent({
          id,
          city,
          appId: rt.app.id,
          source,
          platform,
          externalEventId: typeof b.externalEventId === "string" ? b.externalEventId.trim() : null,
          externalUrl: typeof b.externalUrl === "string" ? b.externalUrl.trim() : null,
          title,
          interest: typeof b.interest === "string" ? b.interest.trim().slice(0, 80) : "social",
          description: typeof b.description === "string" ? b.description.trim().slice(0, 1000) : title,
          venueId,
          backupVenueId: typeof b.backupVenueId === "string" ? b.backupVenueId.trim() : null,
          isPublic: true,
          startAt,
          endAt,
          anchorMemberId: typeof b.anchorMemberId === "string" ? b.anchorMemberId.trim() : null,
          confirmedNetworkAnchors: typeof b.confirmedNetworkAnchors === "number" ? Math.max(0, Math.round(b.confirmedNetworkAnchors)) : 1,
          confirmedNetworkTotal: typeof b.confirmedNetworkTotal === "number" ? Math.max(0, Math.round(b.confirmedNetworkTotal)) : 1,
          approvedExternalCap: typeof b.approvedExternalCap === "number" ? Math.max(0, Math.min(15, Math.round(b.approvedExternalCap))) : 6,
          hideGuestList: true,
          approvalRequired: true,
          externalCrowdDisclosed: b.externalCrowdDisclosed !== false,
          reviewApproved: false,
          status: "pending_review",
        });
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "create_external_event", targetType: "case", targetId: saved.id, mode: "real", ok: true, app: rt.app.id, detail: { city, platform, venueId } });
        return json({ ok: true, event: saved }, 201);
      }
      const externalRsvpReviewPath = path.match(/^\/external-events\/([^/]+)\/rsvps$/);
      if (externalRsvpReviewPath) {
        if (!scoped || url.searchParams.get("city") !== rt.city) return json({ ok: false, reason: "not_found" }, 404);
        if (req.method !== "POST") return json({ ok: false, reason: "method_not_allowed" }, 405);
        if (actor !== "NamedReviewer") return json({ ok: false, reason: "named_reviewer_required" }, 403);
        const command = parseLumaRsvpCommand(await body(req));
        let eventId: string;
        try { eventId = decodeURIComponent(externalRsvpReviewPath[1]!); } catch { return json({ ok: false, reason: "invalid_review" }, 400); }
        if (!command || !eventId || eventId.length > 200) return json({ ok: false, reason: "invalid_review" }, 400);
        const action = command.action === "prepare"
          ? { kind: "prepare" as const, reviewer: user.id, verifiedPhone: command.verifiedPhone }
          : { kind: "reconcile" as const };
        const review = await this.auditedRun({ actor: user.id, roles: user.roles, action: "review_external_rsvp", targetType: "case", targetId: eventId, mode: "real", app: rt.app.id },
          { city: rt.city, decision: command.action }, () => this.reviewExternalRsvp(rt, eventId, command.guestId, action));
        return json(review, review.ok ? 200 : review.reason === "provider_unavailable" ? 503 : review.reason === "not_found" ? 404 : 409);
      }
      const externalEventReviewPath = path.match(/^\/external-events\/([^/]+)\/review$/);
      if (externalEventReviewPath) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        if (actor !== "NamedReviewer") return json({ ok: false, error: "named_reviewer_required" }, 403);
        let eventId: string;
        try { eventId = decodeURIComponent(externalEventReviewPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const b = await body(req) as Record<string, unknown> | undefined;
        const approved = typeof b?.approved === "boolean" ? b.approved : b?.decision === "approve" ? true : b?.decision === "reject" ? false : undefined;
        const publish = b?.publish === true;
        if (!eventId || eventId.length > 200 || approved === undefined) return json({ ok: false, error: "invalid_review" }, 400);
        const reviewed = await this.meetup.reviewExternalEvent(rt.app.id, eventId, approved, user.id);
        if (!reviewed.ok) {
          await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "review_external_event", targetType: "case", targetId: eventId, mode: "real", ok: false, app: rt.app.id, detail: { approved, reason: reviewed.reason } });
          return json({ ok: false, error: reviewed.reason }, reviewed.reason === "not_found" ? 404 : 409);
        }
        let published: Awaited<ReturnType<PgMeetupStore["publishExternalEvent"]>> | undefined;
        let finalEvent = reviewed.event;
        if (approved && publish) {
          published = await this.meetup.publishExternalEvent(rt.app.id, eventId, this.clock.now());
          if (published.ok) {
            finalEvent = published.event;
            const synced = await this.dispatchExternalEventCreateIfConfigured(rt.app.id, finalEvent);
            if (synced) finalEvent = synced;
          }
        }
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "review_external_event", targetType: "case", targetId: eventId, mode: "real", ok: true, app: rt.app.id, detail: { approved, publish, published: published?.ok ?? false } });
        return json({ ok: true, event: finalEvent, ...(published && !published.ok ? { publishError: published.reason } : {}) });
      }
      if (path === "/matchmakers") {
        if (req.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
        if (isCareerDomain(rt.app.id)) return json({ ok: false, code: "forbidden", error: "matchmakers unavailable on career" }, 403);
        const city = url.searchParams.get("city")?.trim() || undefined;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_matchmakers", mode: "real", ok: true, app: rt.app.id, ...(city ? { detail: { city } } : {}) });
        return json({ ok: true, personas: await this.meetup.listMatchmakerPersonas(city, rt.app.id) });
      }
      if (path === "/matchmakers/tickets") {
        if (req.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
        if (isCareerDomain(rt.app.id)) return json({ ok: false, code: "forbidden", error: "matchmakers unavailable on career" }, 403);
        const no = need(["admin", "reviewer"]); if (no) return no;
        const city = url.searchParams.get("city")?.trim().toLowerCase() || undefined;
        const state = url.searchParams.get("state")?.trim() as ExternalSourcingState | undefined;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_sourcing_tickets", mode: "real", ok: true, app: rt.app.id, detail: { ...(city ? { city } : {}), ...(state ? { state } : {}) } });
        return json({ ok: true, tickets: await this.meetup.listSourcingTickets(rt.app.id, { city, state }) });
      }
      if (path === "/matchmakers/prospects") {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        if (isCareerDomain(rt.app.id)) return json({ ok: false, code: "forbidden", error: "matchmakers unavailable on career" }, 403);
        const no = need(["admin", "reviewer"]); if (no) return no;
        const b = await body(req) as Record<string, unknown> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        const city = typeof b.city === "string" ? b.city.trim().toLowerCase() : rt.city;
        const assignedPersonaId = typeof b.assignedPersonaId === "string" ? b.assignedPersonaId.trim() : "";
        const dedupeHash = typeof b.dedupeHash === "string" ? b.dedupeHash.trim() : "";
        const statedAge = typeof b.statedAge === "number" ? Math.floor(b.statedAge) : 0;
        const sourcePlatform = typeof b.sourcePlatform === "string" ? b.sourcePlatform.trim().toLowerCase() as ExternalProspectPlatform : "referral";
        if (!city || !assignedPersonaId || !dedupeHash) return json({ ok: false, error: "invalid_prospect" }, 400);
        const now = this.clock.now();
        const res = await this.meetup.upsertExternalProspect(rt.app.id, {
          ...(typeof b.id === "string" && b.id.trim() ? { id: b.id.trim() } : {}),
          city,
          sourcePlatform,
          assignedPersonaId,
          dedupeHash,
          phoneHash: typeof b.phoneHash === "string" ? b.phoneHash.trim() : null,
          contactHash: typeof b.contactHash === "string" ? b.contactHash.trim() : null,
          firstName: typeof b.firstName === "string" ? b.firstName.trim().slice(0, 80) : "",
          statedAge,
          gender: (typeof b.gender === "string" ? b.gender : "unknown") as MemberGender,
          seeks: Array.isArray(b.seeks) ? b.seeks.filter((s): s is MemberGender => typeof s === "string") : [],
          neighborhood: typeof b.neighborhood === "string" ? b.neighborhood.trim().slice(0, 120) : "",
          facets: b.facets && typeof b.facets === "object" && !Array.isArray(b.facets) ? (b.facets as Record<string, unknown>) : {},
          consentState: (typeof b.consentState === "string" ? b.consentState : "intro_future_optin") as Parameters<PgMeetupStore["upsertExternalProspect"]>[1]["consentState"],
          expiresAt: typeof b.expiresAt === "number" ? b.expiresAt : now + 14 * DAY,
        });
        await this.audit.write({ at: now, actor: user.id, roles: user.roles, action: "upsert_external_prospect", targetType: "case", targetId: res.ok ? res.id : dedupeHash, mode: "real", ok: res.ok, app: rt.app.id, detail: { city, sourcePlatform, ...(res.ok ? {} : { reason: res.reason }) } });
        if (!res.ok) return json({ ok: false, reason: res.reason }, res.reason === "forbidden_app" || res.reason === "underage" || res.reason === "suppressed" ? 403 : 409);
        return json({ ok: true, id: res.id }, 201);
      }
      const ticketScoutPath = path.match(/^\/matchmakers\/tickets\/([^/]+)\/scout$/);
      if (ticketScoutPath) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        if (isCareerDomain(rt.app.id)) return json({ ok: false, code: "forbidden", error: "matchmakers unavailable on career" }, 403);
        const no = need(["admin", "reviewer"]); if (no) return no;
        if (!devShortcutsAllowed(this.env)) return json({ ok: false, error: "scout_emulation_disabled" }, 403);
        const rawMock = this.env.MOCK_SERVICES_URL?.trim() || "";
        if (!rawMock) return json({ ok: false, error: "mock_services_url_missing" }, 503);
        let mockOrigin: string;
        try {
          const parsedMock = new URL(rawMock);
          if (!isLoopbackHostname(parsedMock.hostname)) return json({ ok: false, error: "non_loopback_mock_refused" }, 403);
          mockOrigin = rawMock.replace(/\/+$/, "");
        } catch {
          return json({ ok: false, error: "invalid_mock_services_url" }, 400);
        }
        let ticketId: string;
        try { ticketId = decodeURIComponent(ticketScoutPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const existing = await this.meetup.getSourcingTicket(rt.app.id, ticketId);
        if (!existing) return json({ ok: false, error: "not_found" }, 404);
        const now = this.clock.now();
        const b = (await body(req).catch(() => undefined)) as Record<string, unknown> | undefined;
        const loveApp = typeof b?.platform === "string" && b.platform.trim()
          ? b.platform.trim().toLowerCase()
          : rt.app.id === "friendship" ? "bumble-bff" : "hinge";
        const scoutPlatformMap = new Map<string, ExternalProspectPlatform>([
          ["hinge", "hinge"],
          ["bumble", "bumble"],
          ["bumble-bff", "bumble"],
          ["tinder", "tinder"],
        ]);
        const sourcePlatform = scoutPlatformMap.get(loveApp);
        if (!sourcePlatform) return json({ ok: false, error: "invalid_platform" }, 400);
        const scoutableStates = new Set<ExternalSourcingState>(["member_sparse", "brief_review", "scouting"]);
        if (!scoutableStates.has(existing.state)) {
          await this.audit.write({
            at: now, actor: user.id, roles: user.roles, action: "scout_sourcing_ticket",
            targetType: "case", targetId: ticketId, mode: "real", ok: false, app: rt.app.id,
            detail: { loveApp, reason: "ticket_not_scoutable", state: existing.state },
          });
          return json({ ok: false, reason: "ticket_not_scoutable" }, 409);
        }
        if (!await this.sourcingTicketMemberEligible(rt, existing.memberId, now)) {
          await this.audit.write({
            at: now, actor: user.id, roles: user.roles, action: "scout_sourcing_ticket",
            targetType: "case", targetId: ticketId, mode: "real", ok: false, app: rt.app.id,
            detail: { loveApp, reason: "member_ineligible" },
          });
          return json({ ok: false, reason: "member_ineligible" }, 403);
        }
        const limit = typeof b?.limit === "number" && b.limit > 0 ? Math.min(10, Math.floor(b.limit)) : 3;
        const assignedPersonaId = typeof b?.assignedPersonaId === "string" && b.assignedPersonaId.trim()
          ? b.assignedPersonaId.trim()
          : (existing.assignedPersonaId?.trim() || "");
        if (!assignedPersonaId) {
          return json({ ok: false, error: "persona_required" }, 400);
        }
        const [personaRow] = await this.sql<{ id: string; status: string }[]>`
          select id, status from platform.matchmaker_personas where id = ${assignedPersonaId} limit 1
        `;
        if (!personaRow) {
          return json({ ok: false, error: "persona_not_found" }, 400);
        }
        if (personaRow.status === "suspended") {
          return json({ ok: false, error: "persona_suspended" }, 409);
        }
        const feedRes = await fetch(`${mockOrigin}/love/${encodeURIComponent(loveApp)}/v1/feed?city=${encodeURIComponent(existing.city)}&limit=${limit}`);
        if (!feedRes.ok) return json({ ok: false, error: `love_feed_http_${feedRes.status}` }, 502);
        const feedJson = (await feedRes.json().catch(() => ({}))) as { profiles?: Array<Record<string, unknown>> };
        const profiles = Array.isArray(feedJson.profiles) ? feedJson.profiles : [];
        const scouted: Array<{ prospectId: string; profileId: string; matched: boolean }> = [];
        for (const p of profiles.slice(0, limit)) {
          const statedAge = typeof p.age === "number" ? Math.floor(p.age) : 0;
          if (statedAge < 18) continue;
          const profileId = typeof p.id === "string" ? p.id : typeof p.profileId === "string" ? p.profileId : "";
          if (!profileId) continue;
          const dedupeHash = createHash("sha256").update(`${loveApp}:${profileId}`).digest("hex");
          const upsert = await this.meetup.upsertExternalProspect(rt.app.id, {
            city: existing.city,
            sourcePlatform,
            assignedPersonaId,
            dedupeHash,
            phoneHash: null,
            contactHash: dedupeHash,
            firstName: typeof p.name === "string" ? p.name.split(/\s+/)[0]!.slice(0, 80) : "Prospect",
            statedAge,
            gender: (typeof p.gender === "string" ? p.gender : "unknown") as MemberGender,
            seeks: [],
            neighborhood: typeof p.neighborhood === "string" ? p.neighborhood.slice(0, 120) : "",
            facets: { profileId, bio: typeof p.bio === "string" ? p.bio.slice(0, 200) : "" },
            consentState: "intro_future_optin",
            expiresAt: now + 14 * DAY,
          });
          if (!upsert.ok) continue;
          const likeRes = await fetch(`${mockOrigin}/love/${encodeURIComponent(loveApp)}/v1/like`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ profileId, comment: `Hi from ${existing.city} — loved your profile.` }),
          }).catch(() => null);
          const likeJson = likeRes?.ok ? ((await likeRes.json().catch(() => ({}))) as Record<string, unknown>) : {};
          scouted.push({ prospectId: upsert.id, profileId, matched: Boolean(likeJson.matched || likeJson.matchId) });
        }
        await this.audit.write({
          at: now,
          actor: user.id,
          roles: user.roles,
          action: "scout_sourcing_ticket",
          targetType: "case",
          targetId: ticketId,
          mode: "real",
          ok: true,
          app: rt.app.id,
          detail: { loveApp, scoutedCount: scouted.length },
        });
        return json({ ok: true, ticketId, loveApp, scoutedCount: scouted.length, scouted });
      }
      const ticketTransitionPath = path.match(/^\/matchmakers\/tickets\/([^/]+)\/transition$/);
      if (ticketTransitionPath) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        if (isCareerDomain(rt.app.id)) return json({ ok: false, code: "forbidden", error: "matchmakers unavailable on career" }, 403);
        const no = need(["admin", "reviewer"]); if (no) return no;
        let ticketId: string;
        try { ticketId = decodeURIComponent(ticketTransitionPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const existing = await this.meetup.getSourcingTicket(rt.app.id, ticketId);
        if (!existing) return json({ ok: false, error: "not_found" }, 404);
        const b = await body(req) as Record<string, unknown> | undefined;
        const rawNextState = typeof b?.state === "string" ? b.state.trim() : "";
        if (!rawNextState) return json({ ok: false, error: "state_required" }, 400);
        const validSourcingStates = new Set<ExternalSourcingState>([
          "member_sparse", "brief_review", "scouting", "prospect_qualifying", "prospect_soft_yes",
          "pair_review_desk", "member_probed", "member_yes", "prospect_sms_optin",
          "venue_verified_booked", "pre_brief", "active_arrival", "completed", "member_followup",
          "quality_gate", "warm_invite", "closed",
        ]);
        if (!validSourcingStates.has(rawNextState as ExternalSourcingState)) {
          return json({ ok: false, error: "invalid_state" }, 400);
        }
        const nextState = rawNextState as ExternalSourcingState;
        const now = this.clock.now();
        if (nextState !== "closed" && !await this.sourcingTicketMemberEligible(rt, existing.memberId, now)) {
          await this.audit.write({
            at: now, actor: user.id, roles: user.roles, action: "transition_sourcing_ticket",
            targetType: "case", targetId: existing.id, mode: "real", ok: false, app: rt.app.id,
            detail: { from: existing.state, to: nextState, reason: "member_ineligible" },
          });
          return json({ ok: false, reason: "member_ineligible" }, 403);
        }
        const trimmedReviewItemId = typeof b?.reviewItemId === "string" && b.reviewItemId.trim()
          ? b.reviewItemId.trim()
          : (existing.reviewItemId?.trim() || null);
        const effectiveBookedOpportunityId = typeof b?.bookedOpportunityId === "string" && b.bookedOpportunityId.trim()
          ? b.bookedOpportunityId.trim()
          : (existing.bookedOpportunityId?.trim() || null);
        let warmInviteScript: string | undefined;
        let warmInviteGate: Parameters<PgMeetupStore["upsertSourcingTicket"]>[1]["warmInviteGate"];
        if (nextState === "warm_invite") {
          const gateObj = b?.warmInviteGate && typeof b.warmInviteGate === "object" ? (b.warmInviteGate as Record<string, unknown>) : undefined;
          const reviewApproved = b?.reviewApproved !== false && Boolean(trimmedReviewItemId);
          if (!gateObj || !reviewApproved || !trimmedReviewItemId) {
            return json({ ok: false, reason: "review_and_quality_gate_required" }, 403);
          }
          const [approvedReview] = await rt.scoped(tx => tx<{ opportunity_id: string }[]>`
            select r.opportunity_id
            from network.review_items r
            join network.opportunities o
              on o.app_id = r.app_id and o.id = r.opportunity_id
            join network.participations p
              on p.app_id = o.app_id and p.opportunity_id = o.id
            where r.app_id = ${rt.app.id}
              and r.opportunity_id = ${trimmedReviewItemId}
              and r.decision = 'approve'
              and r.invalidated is null
              and o.city = ${existing.city}
              and p.member_id = ${existing.memberId}
              and (${effectiveBookedOpportunityId}::text is null or r.opportunity_id = ${effectiveBookedOpportunityId})
              and not exists (
                select 1 from platform.external_sourcing_tickets other
                where other.app_id = ${rt.app.id}
                  and other.review_item_id = r.opportunity_id
                  and other.id <> ${existing.id}
              )
            limit 1
          `);
          if (!approvedReview) {
            await this.audit.write({
              at: now, actor: user.id, roles: user.roles, action: "transition_sourcing_ticket",
              targetType: "case", targetId: existing.id, mode: "real", ok: false, app: rt.app.id,
              detail: { from: existing.state, to: nextState, reason: "review_not_approved", reviewItemId: trimmedReviewItemId },
            });
            return json({ ok: false, reason: "review_and_quality_gate_required" }, 403);
          }
          const cityId: CityId = isCity(existing.city) ? existing.city : "nyc";
          const localHour = localParts(now, timeZoneOf(cityId)).hour;
          const withinSafeFollowupHours = localHour >= 9 && localHour < 20;
          const gateInput = {
            meetupCompleted: gateObj.meetupCompleted === true,
            memberAttended: gateObj.memberAttended !== false,
            prospectAttended: gateObj.prospectAttended !== false,
            safetyOrRedFlag: gateObj.safetyOrRedFlag === true || gateObj.safetyFlag === true,
            catfishOrAgeMismatch: gateObj.catfishOrAgeMismatch === true,
            memberQualityPositive: gateObj.memberQualityPositive === true || gateObj.memberFeedbackPositive === true,
            memberVouchedForOthers: gateObj.memberVouchedForOthers === true,
            statedAge: typeof gateObj.statedAge === "number" ? gateObj.statedAge : 0,
            optedOut: gateObj.optedOut === true,
            banned: gateObj.banned === true,
            alreadyMember: gateObj.alreadyMember === true,
            inviteAttempts: typeof gateObj.inviteAttempts === "number"
              ? gateObj.inviteAttempts
              : typeof gateObj.priorInviteCount === "number"
                ? gateObj.priorInviteCount
                : 0,
            safeFollowupWindow: gateObj.safeFollowupWindow !== false && withinSafeFollowupHours,
          };
          warmInviteGate = gateInput;
          const scriptRes = buildQualityGatedNetworkInviteScript(gateInput, {
            variant: b?.variant === "vouched_not_romantic" ? "vouched_not_romantic" : rt.app.id === "friendship" ? "friendship_hang" : "mutual_spark",
            app: rt.app.id === "friendship" ? "friendship" : "love",
            memberFirstName: typeof b?.memberFirstName === "string" ? b.memberFirstName : "your host",
            cityName: getCity(existing.city)?.name ?? existing.city,
          });
          if (!scriptRes.ok) {
            return json({ ok: false, reason: scriptRes.reason }, 403);
          }
          warmInviteScript = scriptRes.text;
        }
        const transitioned = await this.meetup.upsertSourcingTicket(rt.app.id, {
          id: existing.id,
          city: existing.city,
          appId: (existing.appId === "friendship" || existing.appId === "ntwrk" ? existing.appId : "love"),
          memberId: existing.memberId,
          prospectId: typeof b?.prospectId === "string" ? b.prospectId : existing.prospectId,
          prospectDedupeHash: typeof b?.prospectDedupeHash === "string" ? b.prospectDedupeHash : existing.prospectDedupeHash,
          assignedPersonaId: typeof b?.assignedPersonaId === "string" ? b.assignedPersonaId : existing.assignedPersonaId,
          reviewItemId: trimmedReviewItemId,
          bookedOpportunityId: typeof b?.bookedOpportunityId === "string" ? b.bookedOpportunityId : existing.bookedOpportunityId,
          state: nextState,
          offAppSmsOptedIn: typeof b?.offAppSmsOptedIn === "boolean" ? b.offAppSmsOptedIn : existing.offAppSmsOptedIn,
          venueId: typeof b?.venueId === "string" ? b.venueId : existing.venueId,
          closedReason: typeof b?.closedReason === "string" ? b.closedReason : existing.closedReason,
          ...(warmInviteGate ? { warmInviteGate } : {}),
          nowMs: now,
        });
        await this.audit.write({ at: now, actor: user.id, roles: user.roles, action: "transition_sourcing_ticket", targetType: "case", targetId: existing.id, mode: "real", ok: transitioned.ok, app: rt.app.id, detail: { from: existing.state, to: nextState, ...(transitioned.ok ? {} : { reason: transitioned.reason }) } });
        if (!transitioned.ok) return json({ ok: false, reason: transitioned.reason }, 409);
        const updated = await this.meetup.getSourcingTicket(rt.app.id, existing.id);
        return json({ ok: true, ticket: updated, ...(warmInviteScript ? { inviteScript: warmInviteScript } : {}) });
      }
      const matchmakerStatusPath = path.match(/^\/matchmakers\/([^/]+)\/status$/);
      if (matchmakerStatusPath) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        if (isCareerDomain(rt.app.id)) return json({ ok: false, code: "forbidden", error: "matchmakers unavailable on career" }, 403);
        let personaId: string;
        try { personaId = decodeURIComponent(matchmakerStatusPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const b = await body(req) as Record<string, unknown> | undefined;
        const status = b?.status;
        const reason = typeof b?.reason === "string" ? b.reason.trim().slice(0, 500) : undefined;
        const validPersonaStatuses = new Set<PersonaHealthStatus>(["active", "degraded", "suspended"]);
        if (!personaId || personaId.length > 200 || typeof status !== "string" || !validPersonaStatuses.has(status as PersonaHealthStatus)) {
          return json({ ok: false, error: "invalid_matchmaker_status" }, 400);
        }
        const updated = await this.meetup.updateMatchmakerPersonaStatus(personaId, status as PersonaHealthStatus, reason, rt.app.id);
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "update_matchmaker_status", targetType: "case", targetId: personaId, mode: "real", ok: !!updated, app: rt.app.id, ...(reason ? { reason } : {}), detail: { status } });
        return updated ? json({ ok: true, persona: updated.persona, preservedOffAppTickets: updated.preservedOffAppTickets }) : json({ ok: false, error: "not_found" }, 404);
      }
      if (path === "/inbound/resolve") {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
        const b = await body(req) as Record<string, any> | undefined;
        if (typeof b?.id !== "string" || !b.id.startsWith("msg:") || b.id.length > 600) return json({ ok: false, error: "id_required" }, 400);
        const turnId = b.id;
        return result(await this.auditedRun({ actor: user.id, roles: user.roles, action: "resolve_inbound_turn", targetId: turnId, mode: "real", app: rt.app.id }, {},
          async () => (await this.inbox.resolve(turnId)) ? { ok: true } : { ok: false, reason: "not_stuck" }));
      }
      if (req.method === "GET" && path === "/bias") {
        const no = need(["admin", "analyst"]); if (no) return no;
        await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action: "read_bias_reports", mode: "real", ok: true, app: rt.app.id });
        return json({ ok: true, network: rt.id, reports: await this.biasReports(rt) });
      }
      const photoPath = path.match(/^\/members\/([^/]+)\/photos$/);
      if (req.method === "GET" && photoPath) {
        const no = need(["safety"]); if (no) return no;
        let id: string;
        try { id = decodeURIComponent(photoPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const reason = req.headers.get("x-network-reason")?.trim() ?? "";
        if (reason.length < 5 || reason.length > 500 || id.length > 200) return json({ ok: false, reason: "reason_required" }, 400);
        const r = await this.staffPhotos(user, rt, id, reason);
        return r.ok ? json(r) : json({ ok: false, reason: r.reason }, r.reason === "photos_off" ? 503 : 403);
      }
      // Career job and gig postings include read routes. The handler enforces the app, method and staff role.
      const postingResponse = await jobPostingRoutes({
        rt, user, need, audit: e => this.audit.write(e), now: () => this.clock.now(), log: m => this.log(m),
        startEmployerEmailVerify: (memberId, input) => this.startEmployerEmailVerification(rt, memberId, input),
        confirmEmployerEmailVerify: (memberId, input) => this.confirmEmployerEmailVerification(rt, memberId, input),
      })(req, path);
      if (postingResponse) return postingResponse;
      const exchangeResponse = await handleExchangeStaff(
        {
          now: () => this.clock.now(),
          transaction: (_app, fn) => rt.scoped(fn),
          writeAudit: (tx, entry) => writeExchangeStaffAudit(tx, entry),
          qualityBandForMember: (tx, memberId) => resolveMemberQualityBand(tx, memberId),
        },
        req,
        { app: rt.app.id, path, url, user },
      );
      if (exchangeResponse) return exchangeResponse;
      if (req.method !== "POST") return json({ ok: false, error: "not_found" }, 404);
      const m = path.match(/^\/review\/([^/]+)$/);
      if (m) {
        let oppId: string;
        try { oppId = decodeURIComponent(m[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const b = await body(req);
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        const { decision, reason, note, secondsSpent, explanations, objective, swapOut, revision } = b as Record<string, any>;
        const str = (v: unknown, max: number) => v === undefined || (typeof v === "string" && v.length <= max);
        // spec/reviewDeadline.md, "A decision applies only to the revision the reviewer saw": a staff decision always carries it.
        if (!DECISIONS.has(decision) || !Number.isSafeInteger(revision) || revision < 0 || oppId.length > 200 || !str(reason, 64) || !str(note, 2000) || !str(objective, 500) || !str(swapOut, 200)
          || (secondsSpent !== undefined && typeof secondsSpent !== "number")
          || (explanations !== undefined && (typeof explanations !== "object" || explanations === null || Array.isArray(explanations) || Object.values(explanations).some(v => typeof v !== "string" || v.length > 500)))) {
          return json({ ok: false, error: "invalid_review" }, 400);
        }
        return result(await this.review(user, oppId, decision, { reason, note, secondsSpent, explanations, objective, swapOut, revision }, rt));
      }
      const stopPath = path.match(/^\/review\/([^/]+)\/stop$/);
      if (stopPath) {
        let oppId: string;
        try { oppId = decodeURIComponent(stopPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const b = await body(req) as Record<string, unknown> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        const revision = b.revision;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || oppId.length > 200) return json({ ok: false, error: "invalid_review" }, 400);
        return result(await this.stopReview(user, oppId, revision, rt));
      }
      const memberRelClear = path.match(/^\/members\/([^/]+)\/reliability\/clear$/);
      if (path === "/reliability/clear" || memberRelClear) {
        const no = need(["admin", "safety"]); if (no) return no;
        const b = await body(req) as Record<string, any> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        let memberId: string | undefined;
        if (memberRelClear) {
          try { memberId = decodeURIComponent(memberRelClear[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        } else if (typeof b.memberId === "string") {
          memberId = b.memberId;
        }
        if (!memberId || memberId.length > 200) return json({ ok: false, error: "memberId_required" }, 400);
        if (typeof b.note !== "string" || b.note.trim().length < 5 || b.note.length > 2000) return json({ ok: false, error: "note_required" }, 400);
        const mode = b.mode === "reverse_no_show" || b.mode === "reduce_strikes" || b.mode === "clear_all" ? b.mode : "clear_all";
        const reduceBy = typeof b.reduceBy === "number" && Number.isInteger(b.reduceBy) && b.reduceBy > 0 ? b.reduceBy : undefined;
        const notifyMember = typeof b.notifyMember === "boolean" ? b.notifyMember : true;
        const r = await this.clearMemberReliability(user, rt, memberId as MemberId, { note: b.note.trim(), mode, reduceBy, notifyMember });
        return json(r, r.ok ? 200 : 404);
      }
      if (path === "/safety/lift" || path === "/safety/close") {
        const b = await body(req) as Record<string, any> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > 2000)) return json({ ok: false, error: "invalid_note" }, 400);
        if (path === "/safety/lift") return typeof b.memberId === "string" && b.memberId.length <= 200 ? result(await this.liftHold(user, b.memberId, b.note, rt)) : json({ ok: false, error: "memberId_required" }, 400);
        return typeof b.caseId === "string" && b.caseId.length <= 200 ? result(await this.closeCase(user, b.caseId, b.note, rt)) : json({ ok: false, error: "caseId_required" }, 400);
      }
      if (path === "/safety/clear-minor") {
        const b = await body(req) as Record<string, any> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        if (typeof b.note !== "string" || b.note.trim().length < 5 || b.note.length > 2000) return json({ ok: false, error: "note_required" }, 400);
        if (typeof b.memberId !== "string" || !b.memberId || b.memberId.length > 200) return json({ ok: false, error: "memberId_required" }, 400);
        const r = await this.clearMinor(user, rt, b.memberId, b.note);
        return json(r, r.ok ? 200 : 409);
      }
      if (path === "/safety/hold" || path === "/safety/ban" || path === "/safety/dismiss") {
        const b = await body(req) as Record<string, any> | undefined;
        if (!b) return json({ ok: false, error: "invalid_json" }, 400);
        // A decision note of 5 or more characters (archived admin console guide 3.7.1).
        if (typeof b.note !== "string" || b.note.trim().length < 5 || b.note.length > 2000) return json({ ok: false, error: "note_required" }, 400);
        if (b.reportId !== undefined && (typeof b.reportId !== "string" || b.reportId.length > 200)) return json({ ok: false, error: "invalid_report" }, 400);
        if (path === "/safety/dismiss") return typeof b.reportId === "string" ? result(await this.dismissReport(user, rt, b.reportId, b.note)) : json({ ok: false, error: "reportId_required" }, 400);
        if (typeof b.memberId !== "string" || !b.memberId || b.memberId.length > 200) return json({ ok: false, error: "memberId_required" }, 400);
        if (path === "/safety/hold") return result(await this.hold(user, rt, b.memberId, b.note, b.reportId));
        if (b.by !== "phone" && b.by !== "person") return json({ ok: false, error: "by_required" }, 400);
        return result(await this.ban(user, rt, b.memberId, b.by, b.note, b.reportId));
      }
      const relayPath = path.match(/^\/(?:staff\/)?relay\/([^/]+)\/(release|reject)$/);
      if (relayPath) {
        let itemId: string;
        try { itemId = decodeURIComponent(relayPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        const b = (await body(req) ?? {}) as Record<string, any>;
        // A decision note of 5 or more characters, as every other safety decision (the console sends `note`; `reason` is accepted too).
        const note = typeof b.note === "string" ? b.note : typeof b.reason === "string" ? b.reason : undefined;
        if (itemId.length > 200 || (note !== undefined && note.length > 2000)) return json({ ok: false, error: "invalid_relay_decision" }, 400);
        if (note === undefined || note.trim().length < 5) return json({ ok: false, reason: "reason_required", error: "note_required" }, 409);
        const release = relayPath[2] === "release";
        const action = release ? "relay_release" : "relay_reject";
        const selected = itemId.startsWith("pri_") ? await this.photoRelay.item(itemId) : undefined;
        if (!selected) {
          await this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action, targetId: itemId, mode: "real", ok: false, app: rt.app.id, reason: note });
          return result({ ok: false, reason: "not_held" });
        }
        if (selected.app !== rt.app.id) return json({ ok: false, reason: "not_held" }, 404);
        const step = (ok: boolean, detail: Row) => this.audit.write({ at: this.clock.now(), actor: user.id, roles: user.roles, action, targetId: itemId, mode: "real", ok, app: rt.app.id, reason: note, detail });
        await step(true, { phase: "requested" });
        const reviewer = { id: user.id, roles: user.roles };
        let r: ActionResult;
        try {
          if (release && (!this.validPhotoReview(selected, user.id, b.photoReviewToken) || !await this.photoRelay.reviewAuthorized(itemId, reviewer))) {
            await step(false, { phase: "result", delivered: false, refused: "photo_preview_required" });
            return json({ ok: false, reason: "photo_preview_required" }, 403);
          }
          const decided = await this.photoRelay.review(itemId, reviewer, release ? "safe" : "unsafe");
          r = decided ? { ok: true } : { ok: false, reason: "not_held" };
          if (decided && selected.offerId) await this.photoRelayFlow.settle(rt.app.id, selected.offerId);
        } catch (error) {
          await step(false, { phase: "result", delivered: false, refused: "photo_queue_or_review_failed" });
          throw error;
        }
        await step(r.ok, { phase: "result", delivered: false }).catch(e => this.log(`[audit] result row failed: ${(e as Error).message}`));
        return result(r);
      }
      const verifyPath = path.match(/^\/members\/([^/]+)\/verify$/);
      if (verifyPath) {
        const b = await body(req) as Record<string, any> | undefined;
        let id: string;
        try { id = decodeURIComponent(verifyPath[1]!); } catch { return json({ ok: false, error: "invalid_id" }, 400); }
        if (!b || (b.check !== "age" && b.check !== "liveness") || (b.result !== "pass" && b.result !== "fail") || typeof b.note !== "string" || b.note.trim().length < 5 || b.note.length > 2000 || id.length > 200) {
          return json({ ok: false, error: "invalid_verify" }, 400);
        }
        if (b.expectedAgeVersion !== undefined && (b.check !== "age" || typeof b.expectedAgeVersion !== "string" ||
            !/^(?:pending|[a-f0-9]{32})$/.test(b.expectedAgeVersion))) return json({ ok: false, error: "invalid_verify" }, 400);
        return result(await this.verify(user, rt, id, b.check, b.result, b.note, b.expectedAgeVersion));
      }
      if (path === "/invite/seed" && scoped) {
        return await this.issueSeedInvitationBatch(req, rt, user);
      }
      if (path === "/invite") {
        const b = await body(req) as Record<string, any> | undefined;
        const e164 = normalizePhone(b?.phone);
        if (!e164) return json({ ok: false, error: "phone_required" }, 400);
        return result(await this.invite(user, rt, e164));
      }
      if (path === "/teen-intros") {
        const b = await body(req) as Record<string, unknown> | undefined;
        if (typeof b?.on !== "boolean") return json({ ok: false, error: "on_required" }, 400);
        const staff = actor === "NamedReviewer" ? teenSwitchStaff(user, b.staffGrants) : user;
        if (!staff) return json({ ok: false, code: "forbidden", reason: "staff_grants_required" }, 403);
        const r = await this.setTeenIntros(staff, b.on, rt);
        return r.ok || r.reason !== "forbidden" ? result(r) : json({ ...r, code: "forbidden" }, 403);
      }
      if (path === "/safety/older-than-stated") {
        const b = await body(req) as Record<string, any> | undefined;
        if (typeof b?.memberId !== "string" || !b.memberId || b.memberId.length > 200) return json({ ok: false, error: "memberId_required" }, 400);
        return result(await this.reportOlderThanStated(user, rt, b.memberId as MemberId));
      }
      if (path === "/matching") {
        const no = need(["admin"]); if (no) return no;
        const b = await body(req) as Record<string, any> | undefined;
        if (typeof b?.on !== "boolean") return json({ ok: false, error: "on_required" }, 400);
        return result(await this.setMatching(user, b.on, rt));
      }
      if (req.method === "POST" && (path === "/staff/dev/tick" || path === "/dev/tick")) {
        if (!devShortcutsAllowed(this.env)) return json({ ok: false, error: "not_found" }, 404);
        const no = need(["admin"]); if (no) return no;
        const b = await body(req) as Record<string, unknown> | undefined;
        const forceMatching = b?.forceMatching === true || b?.matchingWindow === true;
        const forcePlans = b?.forcePlans === true || b?.matchingWindow === true;
        const networks = Array.isArray(b?.networks)
          ? b.networks.filter((x): x is string => typeof x === "string")
          : named !== null ? [app] : undefined;
        return json(await this.devTick({
          ...(typeof b?.atMs === "number" && Number.isSafeInteger(b.atMs) ? { atMs: b.atMs } : {}),
          ...(forceMatching ? { forceMatching: true } : {}),
          ...(forcePlans ? { forcePlans: true } : {}),
          ...(networks?.length ? { networks } : {}),
        }));
      }
      return json({ ok: false, error: "not_found" }, 404);
    } catch (e) {
      this.log(`[http] ${req.method} ${path} failed: ${(e as Error).message}`);
      return json({ ok: false, error: "internal_error" }, 503);
    }
  };

  /** The console's token may name the signed-in staff member (X-Network-Staff-Id); any other token may not. */
  private reviewerOfRecord(req: Request, user: StaffUser): { user: StaffUser; actor: StepActor } { return reviewerOfRecord(req, user, this.consoleToken); }

  private async sourcingTicketMemberEligible(rt: NetworkRuntime, memberId: string, nowMs: number): Promise<boolean> {
    return rt.scoped(async tx => {
      await tx`select set_config('app.age_as_of', ${new Date(nowMs).toISOString()}, true)`;
      const [row] = await tx<{
        account_status: string;
        opted_out: boolean;
        member_age: number | null;
        person_id: string | null;
        person_deleted_at: Date | null;
        person_phone_hash: string | null;
        membership_state: string | null;
        membership_left_at: Date | null;
        membership_review: string | null;
        matching_age: number | null;
        banned: boolean | null;
        staff_held: boolean | null;
        report_held: boolean | null;
        minor_signal_at: Date | null;
        age_check_failed: boolean | null;
        quarantined: boolean;
        age_carryover: boolean;
        failed_age_facet: boolean;
        phone_held: boolean;
        primary_e164: string | null;
      }[]>`
        select
          m.account_status,
          m.opted_out,
          m.age as member_age,
          m.person_id::text as person_id,
          p.deleted_at as person_deleted_at,
          p.phone_hash as person_phone_hash,
          ms.state as membership_state,
          ms.left_at as membership_left_at,
          ms.review as membership_review,
          ma.age as matching_age,
          ma.banned,
          ma.staff_held,
          ma.report_held,
          ma.minor_signal_at,
          ma.age_check_failed,
          coalesce(m.person_id is not null and exists (
            select 1 from platform.person_safety_quarantine q
            where q.person_id = m.person_id::text and q.active = true and q.cleared_at is null
          ), false) as quarantined,
          coalesce(m.person_id is not null and exists (
            select 1 from platform.age_check_carryovers ac
            where ac.person_id = m.person_id
          ), false) as age_carryover,
          exists (
            select 1 from network.facets f
            where f.app_id = m.app_id and f.member_id = m.id
              and f.source = 'staff' and f.status = 'confirmed'
              and 'verify:age:fail' = any(f.tags)
          ) as failed_age_facet,
          coalesce(m.person_id is not null and exists (
            select 1 from platform.phone_identities ph
            where ph.person_id = m.person_id and ph.hold is not null
          ), false) as phone_held,
          (
            select ph.e164 from platform.phone_identities ph
            where ph.person_id = m.person_id and ph.hold is null
            order by ph.last_seen_at desc nulls last, ph.e164
            limit 1
          ) as primary_e164
        from network.members m
        left join platform.matching_ages ma on ma.app_id = m.app_id and ma.member_id = m.id
        left join platform.people p on p.id = m.person_id
        left join platform.memberships ms on ms.app_id = m.app_id and ms.member_id = m.id
        where m.app_id = ${rt.app.id} and m.id = ${memberId}
        limit 1
      `;
      if (!row) return false;
      if (
        row.account_status !== "active"
        || row.opted_out
        || row.membership_state === "removed"
        || row.membership_state === "restricted"
        || row.membership_left_at !== null
        || row.membership_review !== null
        || row.banned === true
        || row.staff_held === true
        || row.report_held === true
        || row.minor_signal_at !== null
        || row.age_check_failed === true
        || row.quarantined
        || row.age_carryover
        || row.failed_age_facet
        || row.phone_held
      ) {
        return false;
      }
      const accounts = this.accountsFor(tx);
      let standingAge: number | undefined;
      if (row.person_id !== null) {
        if (row.person_deleted_at !== null) return false;
        const hold = await currentStaffHold(tx, rt.app.id, row.person_id);
        if (hold.local !== null || hold.global !== null) return false;
        const phoneHash = row.person_phone_hash ?? (row.primary_e164 ? accounts.phoneHash(row.primary_e164) : null);
        const standing = await accounts.store.ageStanding(row.person_id, phoneHash);
        const ageRec = ageRecordOf(standing, nowMs, false);
        if (ageRec.ageConflict) return false;
        standingAge = ageRec.age;
        if (row.primary_e164) {
          if (await accounts.held(row.primary_e164) || await accounts.banned(row.primary_e164)) return false;
          if (resolveConsent(await accounts.store.lastConsent(row.primary_e164, rt.app.id)) === "opted_out") return false;
        }
      }
      const age = lowestAge(row.member_age, row.matching_age, standingAge);
      return age !== undefined && canBeMatched(age) && !isMinor(age);
    });
  }

  private async dispatchExternalEventCreateIfConfigured(
    appId: AppId,
    event: Awaited<ReturnType<PgMeetupStore["listExternalEvents"]>>[number],
  ) {
    if (event.externalEventId) return undefined;
    const now = this.clock.now();
    const venues = await this.meetup.listVenues(event.city).catch(() => []);
    const venue = venues.find(v => v.id === event.venueId);
    const city: CityId = isCity(event.city) ? event.city : "nyc";
    const capacity = venue?.walkInGroupCapacity ?? Math.max(6, event.confirmedNetworkTotal + event.approvedExternalCap);
    const draft: ExternalEventDraft = {
      id: event.id,
      city,
      platform: event.platform === "meetup" ? "meetup" : "luma",
      source: event.source,
      title: event.title,
      interest: event.interest || "social",
      description: event.description || event.title,
      venueName: venue?.name ?? event.venueId,
      venueAddress: venue?.address ?? "",
      arrivalLandmark: venue?.arrivalLandmark ?? "near the main entrance",
      isPublicVenue: event.isPublic,
      venueWalkInCapacity: capacity,
      startIso: new Date(event.startAt).toISOString(),
      endIso: new Date(event.endAt).toISOString(),
      timezone: timeZoneOf(city),
      anchorFirstName: "Host",
      confirmedNetworkAnchors: event.confirmedNetworkAnchors,
      confirmedNetworkTotal: event.confirmedNetworkTotal,
      targetRoomSize: Math.max(event.confirmedNetworkTotal + event.approvedExternalCap, event.confirmedNetworkTotal),
      reviewApproved: event.reviewApproved,
      allParticipantsAdult: true,
      hideGuestList: event.hideGuestList,
      approvalRequired: event.approvalRequired,
      externalCrowdDisclosed: event.externalCrowdDisclosed,
    };
    const lumaKey = this.env.LUMA_API_KEY?.trim();
    if (event.platform === "luma" && lumaKey) {
      const created = await dispatchLumaCreateEvent(draft, lumaKey, {
        fetchImpl: this.externalEventFetch,
        allowLiveNetwork: true,
        env: this.env,
      }).catch(() => undefined);
      if (created?.ok && created.eventExternalId) {
        return (await this.meetup.setExternalEventProviderIds(appId, event.id, created.eventExternalId, created.eventUrl, now)) ?? undefined;
      }
      return undefined;
    }
    const meetupToken = this.env.MEETUP_OAUTH_ACCESS_TOKEN?.trim();
    if (event.platform === "meetup" && meetupToken) {
      const groupUrlname = this.env.MEETUP_GROUP_URLNAME?.trim() || "thenetwork";
      const created = await dispatchMeetupCreateEvent(draft, groupUrlname, meetupToken, {
        fetchImpl: this.externalEventFetch,
        allowLiveNetwork: true,
        env: this.env,
      }).catch(() => undefined);
      if (created?.ok && created.eventExternalId) {
        return (await this.meetup.setExternalEventProviderIds(appId, event.id, created.eventExternalId, created.eventUrl, now)) ?? undefined;
      }
    }
    return undefined;
  }

  async recordWorkEmailBounce(event: WorkEmailBounceEvent): Promise<{ ok: boolean; oppId?: string }> {
    const targetEmail = event.email?.trim().toLowerCase();
    for (const rt of this.runtimes.values()) {
      if (event.oppId) {
        const oppId = await rt.readState(n => n.opps.has(event.oppId!)
          ? event.oppId!
          : [...n.opps.keys()].find(id => workEmailTagValue(id) === event.oppId));
        if (oppId) {
          const updated = await rt.unitOfWork(n => n.recordWorkEmailBounce(oppId, event.reason));
          if (updated) return { ok: true, oppId };
        }
      } else if (targetEmail) {
        const matchedOppId = await rt.readState(n => {
          const candidates = [...n.opps.values()]
            .filter(o => o.workIntro?.channel === "WarmEmail" && !o.workIntro.emailBounced)
            .sort((a, b) => (b.workIntro?.emailSentAt ?? 0) - (a.workIntro?.emailSentAt ?? 0));
          for (const o of candidates) {
            const cEmail = rt.emailOf(o.workIntro!.candidateId)?.toLowerCase();
            const mEmail = rt.emailOf(o.workIntro!.managerId)?.toLowerCase();
            if (cEmail === targetEmail || mEmail === targetEmail) return o.id;
          }
          return undefined;
        });
        if (matchedOppId) {
          const updated = await rt.unitOfWork(n => n.recordWorkEmailBounce(matchedOppId, event.reason));
          if (updated) return { ok: true, oppId: matchedOppId };
        }
      }
    }
    return { ok: false };
  }

  private verifyResendSvixSignature(rawBody: Uint8Array, headers: Headers, secret: string): boolean {
    const svixId = headers.get("svix-id")?.trim() || headers.get("webhook-id")?.trim();
    const svixTimestamp = headers.get("svix-timestamp")?.trim() || headers.get("webhook-timestamp")?.trim();
    const svixSignature = headers.get("svix-signature")?.trim() || headers.get("webhook-signature")?.trim();
    if (!svixId || !svixTimestamp || !svixSignature) return false;
    if (!/^\d+$/.test(svixTimestamp)) return false;
    const tsSec = Number(svixTimestamp);
    const nowSec = Math.floor(this.clock.now() / 1000);
    if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) return false;
    const keyBytes = secret.startsWith("whsec_")
      ? Buffer.from(secret.slice(6), "base64")
      : Buffer.from(secret, "utf8");
    if (keyBytes.length === 0) return false;
    const signedContent = `${svixId}.${svixTimestamp}.${new TextDecoder().decode(rawBody)}`;
    const expected = createHmac("sha256", keyBytes).update(signedContent, "utf8").digest("base64");
    for (const part of svixSignature.split(/\s+/)) {
      const comma = part.indexOf(",");
      if (comma <= 0) continue;
      const version = part.slice(0, comma);
      const sig = part.slice(comma + 1);
      if (version === "v1" && sig && safeEqual(sig, expected)) return true;
    }
    return false;
  }

  async recordWorkEmailSafetySignal(event: WorkEmailWebhookEvent): Promise<{
    ok: boolean;
    oppId?: string;
    suppressedMembers: number;
    cancelledOpps: number;
    minorSignalPersisted: boolean;
  }> {
    const now = this.clock.now();
    const targetEmail = event.email?.trim().toLowerCase();
    const isUnderage = event.kind === "underage";
    let resolvedOppId: string | undefined = event.oppId;
    const suppressedMemberKeys = new Set<string>();
    const cancelledOppKeys = new Set<string>();
    let minorSignalPersisted = false;

    for (const rt of this.runtimes.values()) {
      if (rt.app.id !== "career") continue;
      const match = await rt.readState(n => {
        const affectedMembers = new Set<MemberId>();
        let oppId: string | undefined;
        if (event.oppId) {
          oppId = n.opps.has(event.oppId)
            ? event.oppId
            : [...n.opps.keys()].find(id => workEmailTagValue(id) === event.oppId);
        }
        if (targetEmail) {
          for (const m of n.memberList()) {
            if (rt.emailOf(m.id)?.toLowerCase() === targetEmail) affectedMembers.add(m.id);
          }
          if (!oppId) {
            const candidates = [...n.opps.values()]
              .filter(o => o.stage !== "closed" && o.workIntro?.channel === "WarmEmail")
              .sort((a, b) => (b.workIntro?.emailSentAt ?? 0) - (a.workIntro?.emailSentAt ?? 0));
            for (const o of candidates) {
              const cEmail = rt.emailOf(o.workIntro!.candidateId)?.toLowerCase();
              const mEmail = rt.emailOf(o.workIntro!.managerId)?.toLowerCase();
              if (cEmail === targetEmail) {
                oppId = o.id;
                affectedMembers.add(o.workIntro!.candidateId);
                break;
              }
              if (mEmail === targetEmail) {
                oppId = o.id;
                affectedMembers.add(o.workIntro!.managerId);
                break;
              }
            }
          }
        }
        if (oppId && affectedMembers.size === 0) {
          const o = n.opps.get(oppId);
          if (o?.workIntro) {
            const cEmail = rt.emailOf(o.workIntro.candidateId)?.toLowerCase();
            const mEmail = rt.emailOf(o.workIntro.managerId)?.toLowerCase();
            if (targetEmail && cEmail === targetEmail) affectedMembers.add(o.workIntro.candidateId);
            else if (targetEmail && mEmail === targetEmail) affectedMembers.add(o.workIntro.managerId);
            else affectedMembers.add(o.workIntro.candidateId);
          }
        }
        const openOppsForAffected = [...n.opps.values()]
          .filter(o => o.stage !== "closed" && (o.id === oppId || o.participants.some(p => affectedMembers.has(p))))
          .map(o => o.id);
        return { oppId, affectedMembers: [...affectedMembers], openOppsForAffected };
      });

      if (match.oppId && !resolvedOppId) resolvedOppId = match.oppId;

      for (const memberId of match.affectedMembers) {
        const key = `${rt.id}:${memberId}`;
        if (suppressedMemberKeys.has(key)) continue;
        const [memberRow] = await rt.scoped(tx => tx<{ person_id: string | null }[]>`
          select person_id::text as person_id
          from network.members
          where app_id = ${rt.app.id} and id = ${memberId}
          limit 1
        `).catch(() => []);
        const personId = memberRow?.person_id ?? null;

        if (isUnderage && personId) {
          await this.sql`
            insert into platform.person_minor_signals (person_id, at)
            values (${personId}::uuid, ${new Date(now)}::timestamptz)
            on conflict (person_id) do update set at = greatest(platform.person_minor_signals.at, excluded.at)
          `;
          minorSignalPersisted = true;
        }

        if (personId) {
          await this.stopped(this.apps.career, personId, isUnderage ? "global" : "app");
        }

        await rt.unitOfWork(async n => {
          const m = n.memberList().find(x => x.id === memberId);
          if (isUnderage) {
            rt.unit.minorSignals.push({ memberId, at: now });
            minorSignalPersisted = true;
          }
          if (m && !m.optedOut) {
            await n.onInbound({
              id: `work-email-${event.kind}:${memberId}:${now}`,
              memberId,
              body: "STOP",
              ts: now,
              channel: "imessage",
              keyword: "STOP",
            });
          }
          rt.unit.optOut.set(memberId, true);
        });
        suppressedMemberKeys.add(key);
      }

      if (match.openOppsForAffected.length > 0) {
        await rt.unitOfWork(n => {
          for (const oppId of match.openOppsForAffected) {
            const o = n.opps.get(oppId);
            if (!o) continue;
            if (o.stage === "closed") {
              cancelledOppKeys.add(`${rt.id}:${oppId}`);
              continue;
            }
            if (o.workIntro) n.recordWorkEmailBounce(oppId, event.reason ?? event.kind);
            if (o.stage === "review") {
              n.decide(oppId, "reject", { reviewer: "work_email_webhook", reason: event.reason ?? event.kind });
            }
            cancelledOppKeys.add(`${rt.id}:${oppId}`);
          }
        });
      }
    }

    return {
      ok: suppressedMemberKeys.size > 0 || cancelledOppKeys.size > 0 || minorSignalPersisted,
      ...(resolvedOppId ? { oppId: resolvedOppId } : {}),
      suppressedMembers: suppressedMemberKeys.size,
      cancelledOpps: cancelledOppKeys.size,
      minorSignalPersisted,
    };
  }

  private async workEmailWebhook(req: Request): Promise<Response> {
    const dev = devShortcutsAllowed(this.env);
    const webhookSecret = this.env.WORK_EMAIL_WEBHOOK_SECRET?.trim();
    // In deployed environments, NEVER fall back to outbound API keys as an inbound webhook secret.
    const expectedSecret = webhookSecret || (dev ? this.env.WORK_EMAIL_API_KEY?.trim() : undefined);
    if (!expectedSecret && !dev) {
      return json({ ok: false, error: "work_email_webhook_secret_missing" }, 503);
    }
    const bytes = await readCapped(req, MAX_BODY_BYTES);
    if (bytes === "too_large") return json({ ok: false, error: "payload_too_large" }, 413);
    if (expectedSecret) {
      const hasSvixHeaders = Boolean(
        req.headers.get("svix-signature") || req.headers.get("webhook-signature"),
      );
      if (hasSvixHeaders) {
        if (!this.verifyResendSvixSignature(bytes, req.headers, expectedSecret)) {
          return json({ ok: false, error: "invalid_signature" }, 401);
        }
      } else if (expectedSecret.startsWith("whsec_")) {
        return json({ ok: false, error: "invalid_signature" }, 401);
      } else {
        const auth = req.headers.get("authorization")?.trim() ?? "";
        const provided = auth.toLowerCase().startsWith("bearer ")
          ? auth.slice(7).trim()
          : (req.headers.get("x-work-email-secret")?.trim() ?? "");
        if (!provided || !safeEqual(provided, expectedSecret)) {
          return json({ ok: false, error: "invalid_signature" }, 401);
        }
      }
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return json({ ok: false, error: "invalid_json" }, 400);
    }
    const evt = parseWorkEmailWebhookEvent(payload);
    if (!evt) return json({ ok: true, ignored: true });
    if (evt.kind === "ooo") {
      return json({ ok: true, kind: "ooo", ignored: true, bounced: false, stopped: false });
    }
    if (evt.kind === "soft_bounce") {
      return json({
        ok: true,
        kind: "soft_bounce",
        bounced: false,
        suppressed: false,
        ...(evt.oppId ? { oppId: evt.oppId } : {}),
      });
    }
    if (evt.kind === "hard_bounce") {
      const res = await this.recordWorkEmailBounce(evt);
      return json({
        ok: true,
        kind: "hard_bounce",
        bounced: res.ok,
        ...(res.oppId ? { oppId: res.oppId } : {}),
      });
    }
    if (evt.kind === "underage" || evt.kind === "stop") {
      const enforcement = await this.recordWorkEmailSafetySignal(evt);
      await this.audit.write({
        at: this.clock.now(),
        actor: "work_email_webhook",
        roles: [],
        action: evt.kind === "underage" ? "work_email_minor_signal" : "work_email_stop_signal",
        targetType: "opportunity",
        targetId: enforcement.oppId ?? evt.oppId ?? evt.email ?? "unknown",
        mode: "real",
        ok: enforcement.ok,
        app: "career",
        detail: {
          kind: evt.kind,
          suppressedMembers: enforcement.suppressedMembers,
          cancelledOpps: enforcement.cancelledOpps,
          minorSignalPersisted: enforcement.minorSignalPersisted,
          ...(evt.reason ? { reason: evt.reason } : {}),
        },
      });
      return json({
        ok: true,
        kind: evt.kind,
        bounced: false,
        suppressed: enforcement.suppressedMembers > 0,
        stopped: enforcement.suppressedMembers > 0,
        isMinor: evt.kind === "underage",
        suppressedMembers: enforcement.suppressedMembers,
        cancelledOpps: enforcement.cancelledOpps,
        minorSignalPersisted: enforcement.minorSignalPersisted,
        ...(enforcement.oppId ?? evt.oppId ? { oppId: enforcement.oppId ?? evt.oppId } : {}),
      });
    }
    await this.audit.write({
      at: this.clock.now(),
      actor: "work_email_webhook",
      roles: [],
      action: "work_email_reply_received",
      targetType: "opportunity",
      targetId: evt.oppId ?? evt.email ?? "unknown",
      mode: "real",
      ok: true,
      app: "career",
      detail: { kind: "reply" },
    });
    return json({
      ok: true,
      kind: "reply",
      bounced: false,
      replied: true,
      ...(evt.oppId ? { oppId: evt.oppId } : {}),
    });
  }

  private async reviewExternalRsvp(rt: NetworkRuntime, eventId: string, guestId: string, action: Parameters<typeof reviewLumaRsvp>[0]["action"]) {
    const review = await rt.scoped(tx => {
      const nowMs = this.clock.now();
      return reviewLumaRsvp({
        tx, accounts: this.accountsFor(tx), scope: { app: rt.app.id, city: rt.city, eventId }, guestId, now: () => this.clock.now(), action,
        readGuest: (providerEventId, providerGuestId) => readLumaGuest({
          eventId: providerEventId, guestId: providerGuestId, nowMs, apiKey: this.env.LUMA_API_KEY ?? "", fetchImpl: this.lumaGuestFetch, env: this.env,
        }),
      });
    });
    const lumaKey = this.env.LUMA_API_KEY?.trim();
    const targetLumaStatus = review.ok && action.kind !== "webhook"
      ? (action.kind === "prepare" && review.status === "reserved")
        ? "approved"
        : (review.status === "approved" || review.status === "declined")
          ? review.status
          : undefined
      : undefined;
    if (lumaKey && targetLumaStatus) {
      const [ev] = await this.sql<{ external_event_id: string | null }[]>`
        select external_event_id from platform.external_events where id = ${eventId} and platform = 'luma'
      `.catch(() => []);
      if (ev?.external_event_id) {
        await dispatchLumaUpdateGuestStatus(ev.external_event_id, guestId, targetLumaStatus, lumaKey, {
          fetchImpl: this.externalEventFetch,
          allowLiveNetwork: true,
          env: this.env,
        }).catch(e => {
          this.log(`[external-events] luma guest status sync failed (${eventId}:${guestId}): ${(e as Error).message}`);
        });
      }
    }
    return review;
  }

  /** POST /webhooks/luma: verify HMAC-SHA256 signature on raw body, normalize, and persist adult-screened RSVPs. */
  private async lumaWebhook(req: Request): Promise<Response> {
    if (!this.lumaWebhookSecret) return json({ ok: false, error: "luma_webhook_secret_missing" }, 503);
    const bytes = await readCapped(req, MAX_BODY_BYTES);
    if (bytes === "too_large") return json({ ok: false, error: "payload_too_large" }, 413);
    const raw = new TextDecoder().decode(bytes);
    const providerSignature = req.headers.get("webhook-signature");
    const sigHeader = req.headers.get("x-luma-signature") ?? req.headers.get("luma-signature");
    const tsHeader = req.headers.get("x-luma-timestamp");
    const nowMs = this.clock.now();
    const valid = providerSignature !== null
      ? await verifyLumaProviderWebhookSignature(this.lumaWebhookSecret, raw, providerSignature, nowMs)
      : await verifyLumaWebhookSignature(this.lumaWebhookSecret, raw, sigHeader, {
          ...(tsHeader !== null ? { timestampHeader: tsHeader, nowMs } : {}),
        });
    if (!valid) return json({ ok: false, error: "invalid_signature" }, 401);
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ ok: false, error: "invalid_json" }, 400);
      payload = parsed as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: "invalid_json" }, 400);
    }
    const normalized = normalizeLumaWebhookEvent(payload, new Date(nowMs).toISOString());
    if (normalized.kind === "ignored") return json({ ok: true, kind: "ignored", rawType: normalized.rawType });
    const event = await this.meetup.findExternalEventByExternalId("luma", normalized.eventExternalId);
    if (!event) return json({ ok: false, error: "event_not_found" }, 404);
    if (normalized.kind === "cancellation") {
      await this.sql`
        update platform.external_events
        set status = 'cancelled', updated_at = ${new Date(nowMs)}
        where id = ${event.id} and platform = 'luma' and external_event_id = ${normalized.eventExternalId}
          and status in ('draft', 'pending_review', 'published', 'active')
      `;
      await this.meetup.releaseVenueConcurrentHold(`ext_event:${event.id}`).catch(() => {});
      await this.notifyExternalEventCancellation(
        { id: event.id, appId: event.appId, title: event.title, startAt: event.startAt },
        "anchor_drop",
        nowMs,
      );
      return json({ ok: true, kind: "cancellation", eventId: event.id });
    }
    const rt = this.runtimeFor(event.appId, event.city);
    if (!rt) return json({ ok: false, error: "event_not_found" }, 404);
    const notification = normalized.status === "declined" ? "decline" : payload.type === "guest.registered" ? "registration" : undefined;
    const reviewResponse = async () => {
      const review = await this.reviewExternalRsvp(rt, event.id, normalized.guestExternalId, {
        kind: "webhook", providerEventId: normalized.eventExternalId, ...(notification ? { notification } : {}),
      });
      if (review.ok || review.reason === "guest_ineligible") {
        return json({ ok: true, kind: "rsvp", eventId: event.id, result: review });
      }
      if (review.reason === "provider_unavailable") return json({ ok: false, error: review.reason }, 503);
      return review.reason === "not_reviewed" ? undefined : json({ ok: false, error: "event_not_found" }, 404);
    };
    const review = await reviewResponse();
    if (review) return review;
    const rsvpResult = await this.meetup.recordExternalEventRsvp({
      eventId: event.id,
      externalEventId: normalized.eventExternalId,
      platform: "luma",
      guestExternalId: normalized.guestExternalId,
      firstName: normalized.firstName,
      confirmedAdult18Plus: normalized.confirmedAdult18Plus,
      screeningAnswer: normalized.screeningAnswerText,
      providerStatus: normalized.status,
      nowMs,
    });
    if (rsvpResult.reason === "provider_unavailable") return json({ ok: false, error: rsvpResult.reason }, 503);
    if (notification === "registration" && rsvpResult.ok && rsvpResult.status === "declined") {
      return await reviewResponse() ?? json({ ok: false, error: "provider_unavailable" }, 503);
    }
    return json({ ok: true, kind: "rsvp", eventId: event.id, result: rsvpResult });
  }

  /** POST /webhooks/blooio[/:app]: verify the signature on the raw body (the prototype's rules), parse, handle. 401 never retries; 500 asks Blooio to retry. */
  private async webhook(req: Request, secret: string | undefined, app?: AppId): Promise<Response> {
    if (!secret) return json({ ok: false, error: "webhook_secret_missing" }, 503);
    const bytes = await readCapped(req, MAX_BODY_BYTES);
    if (bytes === "too_large") return json({ ok: false, error: "payload_too_large" }, 413);
    const raw = new TextDecoder().decode(bytes);
    const sig = verifyBlooioSignature(secret, req.headers.get(SIGNATURE_HEADER), raw, Math.floor(this.clock.now() / 1000));
    if (!sig.ok) return json({ ok: false, error: `signature_${sig.reason}` }, 401);
    let ev: ChannelEvent;
    try { ev = parseBlooioWebhook(raw, this.clock.now(), this.env); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    try {
      // A message goes through the inbox (stored first: once per provider id, in order per sender); 200 once it is stored.
      if (ev.kind === "message" && !ev.isGroup) return json({ ok: true, result: await this.inbox.receive(ev, app) });
      return json({ ok: true, result: await this.inbound(ev, app ? { app } : {}) });
    } catch (e) {
      this.log(`[inbound] processing failed: ${(e as Error).message}`);
      return json({ ok: false, error: "processing_failed" }, 500);
    }
  }

  async devTick(opts: { atMs?: number; forceMatching?: boolean; forcePlans?: boolean; networks?: readonly string[] } = {}): Promise<{
    ok: true;
    at: number;
    ran: Record<string, boolean>;
    reviewQueue: Record<string, number>;
    opps: Record<string, number>;
  }> {
    if (!devShortcutsAllowed(this.env)) throw new Error("devTick is for PLATFORM_ENV=dev only");
    const at = opts.atMs ?? this.clock.now();
    await this.inboxTick();
    await this.refreshEngineBudgets();
    const filter = opts.networks?.length ? new Set(opts.networks) : undefined;
    const targets = [...this.runtimes.values()].filter(rt => !filter || filter.has(rt.id) || filter.has(rt.app.id));
    const ran: Record<string, boolean> = {};
    for (const rt of targets) {
      ran[rt.id] = await rt.tick({
        ...(opts.atMs !== undefined ? { now: opts.atMs } : {}),
        ...(opts.forceMatching ? { forceMatching: true } : {}),
        ...(opts.forcePlans ? { forcePlans: true } : {}),
      });
    }
    await this.reviewJudgeTick();
    await this.notifyTick();
    await this.trajectoryWriter?.flush().catch(e => this.log(`[trajectory] flush failed: ${(e as Error).message}`));
    const reviewQueue: Record<string, number> = {};
    const opps: Record<string, number> = {};
    for (const rt of targets) {
      const queue = await rt.reviewQueue();
      reviewQueue[rt.id] = queue.length;
      opps[rt.id] = await rt.readState(net => net.opps.size);
    }
    return { ok: true, at, ran, reviewQueue, opps };
  }

  async close(force = false) {
    this.judgeAbort.abort();
    const closed = await Promise.allSettled([
      this.trajectoryWriter?.flush(),
      this.audit.close(force),
      this.sql.end(force ? { timeout: 0 } : undefined),
    ]);
    const failed = closed.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed.length === 1) throw failed[0]!.reason;
    if (failed.length > 1) {
      const summary = failed.map(f => (f.reason instanceof Error ? f.reason.message : String(f.reason))).join("; ");
      throw new AggregateError(failed.map(f => f.reason), summary);
    }
  }
}

export function reviewerOfRecord(req: Request, user: StaffUser, consoleToken: string | undefined): { user: StaffUser; actor: StepActor } {
  const token = { user, actor: "SharedToken" as const };
  const named = req.headers.get("x-network-staff-id")?.trim();
  if (!named || !consoleToken) return token;
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!match) return token;
  const given = match[1]!.trim();
  const a = Buffer.from(given), b = Buffer.from(consoleToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return token;
  if (named.length > 200 || !/^([^\s@]+@[^\s@]+\.[^\s@]+|token:[a-z_+]+#[0-9a-f]{8})$/i.test(named)) return token;
  return { user: { ...user, id: named }, actor: "NamedReviewer" };
}

function teenSwitchStaff(serviceUser: StaffUser, rawGrants: unknown): StaffUser | undefined {
  if (!Array.isArray(rawGrants) || rawGrants.length > (APP_IDS.length + 1) * 2) return;
  const delegated: RoleGrant[] = [];
  for (const raw of rawGrants) {
    if (typeof raw !== "string" || raw.length > 20) return;
    try {
      const grant = parseGrant(raw, "teen introduction grants");
      if ((grant.role !== "admin" && grant.role !== "safety") || raw !== `${grant.role}@${grant.app}`) return;
      delegated.push(grant);
    } catch {
      return;
    }
  }
  const operator = staffUser(serviceUser.id, delegated, serviceUser.via);
  const grants: RoleGrant[] = [];
  for (const app of APP_IDS) {
    if (allowed(operator, ["admin"], app, "real") && allowed(serviceUser, ["admin"], app, "real")) {
      grants.push({ role: "admin", app });
    } else if (allowed(operator, ["safety"], app, "real") && allowed(serviceUser, ["safety"], app, "real")) {
      grants.push({ role: "safety", app });
    }
  }
  return staffUser(operator.id, grants, operator.via);
}

/**
 * Review items waiting longer than the app's SLA (love 6 h, career 24 h, the others 12 h;
 * platform apps.ts DEFAULT_SLA_HOURS): one "[alert] review SLA" line per item, once (`seen`).
 * An item with no `deadline` does not expire.
 */
export function slaAlerts(network: string, queue: readonly { oppId: string; queuedAt: number; deadline?: number }[], now: number, hours: number, seen: Set<string>): string[] {
  const out: string[] = [];
  const key = (id: string) => `${network}|${id}`;
  // Items that left the queue are forgotten (the set holds only waiting items).
  for (const k of seen) if (k.startsWith(`${network}|`) && !queue.some(q => key(q.oppId) === k)) seen.delete(k);
  for (const q of queue) {
    if (seen.has(key(q.oppId)) || !waitExceedsSla(now, q.queuedAt, hours * 3_600_000)) continue;
    seen.add(key(q.oppId));
    out.push(`[alert] review SLA ${network}: item ${q.oppId} waited ${Math.round((now - q.queuedAt) / 60_000)} min (SLA ${hours} h${q.deadline === undefined ? "" : `, expires unsent in ${Math.max(0, Math.round((q.deadline - now) / 60_000))} min`})`);
  }
  return out;
}

/** Per-app webhook secrets from the environment: <APP>_BLOOIO_WEBHOOK_SECRET. */
export function webhookSecretsFromEnv(env: Env = process.env): Partial<Record<AppId, string>> {
  const out: Partial<Record<AppId, string>> = {};
  for (const a of Object.keys(APPS) as AppId[]) { const s = env[`${a.toUpperCase()}_BLOOIO_WEBHOOK_SECRET`] ?? env[`${publicAppId(a).toUpperCase()}_BLOOIO_WEBHOOK_SECRET`]; if (s) out[a] = s; }
  return out;
}

const turnJson = (turn: TurnResponse) => new Response(cloudJson(turn), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
const json = (data: unknown, status = 200) => Response.json(data, {status,headers:{"cache-control":"no-store"}});
const result = (r: ActionResult) => json(r, r.ok ? 200 : 409);
async function body(req: Request): Promise<unknown> {
  try {
    const raw = await readCappedText(req, MAX_BODY_BYTES);
    if (raw === "too_large") return undefined;
    const b = JSON.parse(raw);
    return b && typeof b === "object" ? b : undefined;
  } catch { return undefined; }
}
