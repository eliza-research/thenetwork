// Product story traceability:
// - F7  (spec/product/stories.md#story-f7--connect-my-own-information)
// - F14 (spec/product/stories.md#story-f14--ask-for-bounded-help)
// - F17 (spec/product/stories.md#story-f17--schedule-a-meeting)
// - F18 (spec/product/stories.md#story-f18--keep-a-meeting-on-track)
// - F24 (spec/product/stories.md#story-f24--export-or-delete-my-data)
import { describe, expect, test } from "vitest";
import {
  phoneConsentBindingCurrent,
  appLeaveMemberCurrent,
  beginPrivacyRequest,
  canBeginPrivacyRequest,
  canRecordAppForget,
  canRecordLeaveConsent,
  hasScopedMembership,
  initial as privacyInitial,
  inv as privacyInv,
  lawConsentCannotPredatePhoneBinding,
  privacySupportReasonMax,
  privacySupportReasonMin,
  privacySupportWindowMs,
  recordAppForget,
  recordLeaveConsent,
} from "../../packages/core/src/generated/accountPrivacy.ts";
import {
  bookReplacementPlan,
  canTryGroupReplacement,
  eligibleSource,
  lawAnEarlierSlotCannotReplaceTheBooking,
  lawAnswerNeedsItsDeliveredReplacement,
  lawRecoveryRequiresAPreStartWithdrawal,
  lawReplacementNeedsFreshReviewAndQuorum,
  mayOfferReviewedAlternate,
  recoveryPlanCanProceed,
  replacementAnswerAllowed,
  viableReplacementSlot,
} from "../../packages/core/src/generated/bookedGroupReplacement.ts";
import {
  boundedHelperCanRank,
  boundedHelpRoute,
  homeHelpAlternativeKnown,
  homeHelpDraftAllowed,
  homeHelperSetAllowed,
  homeHelpOfferChangeAllowed,
  homeHelpTaskKnown,
  initial as homeHelpInitial,
  inv as homeHelpInv,
  lawBoundedHelperNeedsCommonPresence,
  lawHighRiskHelpTakesPrecedence,
  lawHomeHelpNeverUsesPublicSearch,
  lawUnfamiliarHomeSingletonIsDisallowed,
  needsSecondHomeHelper,
  openHomeHelpCase,
} from "../../packages/core/src/generated/boundedHelp.ts";
import {
  calendarAuthorityLifetimeMs,
  calendarBridgeOwnerAllowed,
  calendarBridgeProofCurrent,
  calendarBusyIntervalLimit,
  calendarCoverageAllowed,
  calendarCoverageMaxMs,
  calendarGrantCurrent,
  calendarIntervalsOverlap,
  calendarIntervalWithin,
  calendarObservationCurrent,
  calendarObservationFresh,
  calendarObservationMaxAgeMs,
  calendarPreferenceMayApply,
  calendarPreloadSeatAllowed,
  calendarSchedulingPurpose,
  calendarSignal,
  calendarSource,
  lawCalendarBridgeProofNeedsExactOwner,
  lawCalendarIncompleteCoverageIsNeverFree,
  lawCalendarNeedsLocalConsent,
} from "../../packages/core/src/generated/calendarFreeBusy.ts";
import {
  calendarChoice,
  calendarDownloadAllowed,
  calendarInviteExpiresAt,
  calendarInviteLifetimeMs,
  calendarInvitePath,
  calendarMeetingEligible,
  lawCalendarLinkEndsByStartAndLifetime,
  lawCalendarLinkExpires,
  lawCalendarLinkNeedsCurrentOwner,
  lawCalendarNeedsBookingNotice,
} from "../../packages/core/src/generated/calendarInvite.ts";
import {
  lateArrivalBookingCurrent,
  lateArrivalBookingReceiptCurrent,
  lateArrivalGraceMs,
  lateArrivalIsPair,
  lateArrivalLeadMs,
  lateArrivalMinimumRoster,
  lateArrivalNotice,
  lateArrivalPairNotice,
  lateArrivalReportTimeCurrent,
  lateArrivalRosterReady,
  lateArrivalWindow,
  lawLateArrivalCannotPrecedeBookingReceipt,
  lawLateArrivalGroupCannotUsePairRoster,
  lawLateArrivalPairNeedsBoth,
} from "../../packages/core/src/generated/groupLateArrival.ts";
import {
  alwaysActionNeedsBoundCommand,
  alwaysReviewNeedsEligibleBatch,
  canCheckBatch,
  canCheckItems,
  canReadCommand,
  checkBatch,
  checkItems,
  initial as reviewInitial,
  inv as reviewInv,
  lawDeadlineDoesNotIncludeExpiry,
  lawFutureGmailRefused,
  maxSuggestions,
  observedTimeAllowed,
  readCommand,
  reviewBeforeExpiry,
} from "../../packages/core/src/generated/profileSuggestionReview.ts";
import {
  canReadCollectionReceipt,
  canReadCollectionTurn,
  canReadLiveSourceConsent,
  canStartSourceCollection,
  collectionPreviewUnchanged,
  collectionReceiptLimit,
  collectionRevisionIsOriginal,
  initial as sourceInitial,
  inv as sourceInv,
  lawSourceUseNeedsCurrentEligibility,
  readCollectionReceipt,
  readCollectionTurn,
  readLiveSourceConsent,
  sourceUseAllowed,
  startSourceCollection,
} from "../../packages/core/src/generated/profileSuggestionSource.ts";
import { defineStoryFlow } from "./qa-helpers.ts";

describe("Bounded Help, Calendar, Group Replacement, and Privacy Story QA (F7, F14, F17, F18, F24)", () => {
  test("boundedHelp.md (F14) routes high-risk and home-entry help safely and enforces two-helper or known-singleton home rosters", async () => {
    const flow = defineStoryFlow({
      id: "qa-bounded-help-f14",
      title: "Bounded help admission and private home-help roster rules (F14)",
      stories: [
        'spec/boundedHelp.md, "Story: Ask for manageable help without unexpected contact"',
        'spec/boundedHelp.md, "Story: Review a private home-help plan with a fixed roster"',
      ],
      run() {
        // High-risk refusal takes precedence over home-entry and public search.
        expect(boundedHelpRoute(true, false)).toBe("RefuseHighRiskHelp");
        expect(boundedHelpRoute(true, true)).toBe("RefuseHighRiskHelp");
        expect(boundedHelpRoute(false, true)).toBe("ReviewHomeEntryHelp");
        expect(boundedHelpRoute(false, false)).toBe("SearchPublicHelp");
        expect(lawHomeHelpNeverUsesPublicSearch(false)).toBe(true);
        expect(lawHomeHelpNeverUsesPublicSearch(true)).toBe(true);
        expect(lawHighRiskHelpTakesPrecedence(false)).toBe(true);
        expect(lawHighRiskHelpTakesPrecedence(true)).toBe(true);

        // Only an adult without an existing open case opens a home-help safety case.
        expect(openHomeHelpCase(true, false)).toBe(true);
        expect(openHomeHelpCase(true, true)).toBe(false);
        expect(openHomeHelpCase(false, false)).toBe(false);

        // Home entry requires >= 2 helpers or 1 known helper, and helpers must share presence.
        expect(homeHelperSetAllowed(2, false)).toBe(true);
        expect(homeHelperSetAllowed(1, true)).toBe(true);
        expect(homeHelperSetAllowed(1, false)).toBe(false);
        expect(needsSecondHomeHelper(true, 1, false)).toBe(true);
        expect(needsSecondHomeHelper(true, 1, true)).toBe(false);
        expect(needsSecondHomeHelper(false, 1, false)).toBe(false);
        expect(boundedHelperCanRank(true, true)).toBe(true);
        expect(boundedHelperCanRank(true, false)).toBe(false);
        expect(lawBoundedHelperNeedsCommonPresence(true)).toBe(true);
        expect(lawUnfamiliarHomeSingletonIsDisallowed(1)).toBe(true);

        // Private home-help plan offer and draft constraints.
        expect(homeHelpInv(homeHelpInitial)).toBe(true);
        expect(homeHelpOfferChangeAllowed(true, true)).toBe(true);
        expect(homeHelpOfferChangeAllowed(true, false)).toBe(false);
        expect(homeHelpOfferChangeAllowed(false, true)).toBe(false);
        expect(homeHelpTaskKnown("MoveFurniture")).toBe(true);
        expect(homeHelpTaskKnown("CarryBoxes")).toBe(true);
        expect(homeHelpTaskKnown("UnknownTask")).toBe(false);
        expect(homeHelpAlternativeKnown("NoSuitableService")).toBe(true);
        expect(homeHelpAlternativeKnown("UnknownAlt")).toBe(false);
        const now = 1_000_000;
        expect(homeHelpDraftAllowed(true, true, true, true, now, now + 60_000, now + 120_000, now + 3_720_000, 60)).toBe(true);
        expect(homeHelpDraftAllowed(false, true, true, true, now, now + 60_000, now + 120_000, now + 3_720_000, 60)).toBe(false);
        expect(homeHelpDraftAllowed(true, false, true, true, now, now + 60_000, now + 120_000, now + 3_720_000, 60)).toBe(false);
      },
    });
    await flow.run(undefined);
  });

  test("calendarFreeBusy.md, profileSuggestionSource.md, and profileSuggestionReview.md (F7/F17) enforce consent, fresh anonymous proofs, and explicit review", async () => {
    const flow = defineStoryFlow({
      id: "qa-calendar-free-busy-and-f7",
      title: "Authorized calendar free/busy and user-controlled source imports (F7, F17)",
      stories: [
        'spec/calendarFreeBusy.md, "Story: Use my authorized calendar to choose a time"',
        'spec/profileSuggestionSource.md, "Story: Collect suggestions from sources I authorized"',
        'spec/profileSuggestionSource.md, "Story: Stop collection or remove data from one connector"',
        'spec/profileSuggestionReview.md, "Story: Review suggestions before they change my profile"',
      ],
      run() {
        expect(calendarSchedulingPurpose).toBe("network-scheduling-free-busy-v1");
        expect(calendarSource).toBe("google_calendar");
        expect(calendarObservationMaxAgeMs).toBe(5 * 60_000);
        expect(calendarCoverageMaxMs).toBe(8 * 86_400_000);
        expect(calendarBusyIntervalLimit).toBe(256);
        expect(calendarAuthorityLifetimeMs).toBe(30_000);

        const now = 10_000_000;
        expect(calendarGrantCurrent(true, true, true, true, now - 60_000, now + 60_000, now)).toBe(true);
        expect(calendarGrantCurrent(false, true, true, true, now - 60_000, now + 60_000, now)).toBe(false);
        expect(lawCalendarNeedsLocalConsent(true, true, true, now - 60_000, now + 60_000, now)).toBe(true);

        expect(calendarObservationFresh(now - 60_000, now)).toBe(true);
        expect(calendarObservationFresh(now - calendarObservationMaxAgeMs, now)).toBe(false);
        expect(calendarObservationCurrent(true, true, now - 120_000, now - 60_000, now)).toBe(true);
        expect(calendarObservationCurrent(true, false, now - 120_000, now - 60_000, now)).toBe(false);

        expect(calendarCoverageAllowed(now, now + 86_400_000, 12)).toBe(true);
        expect(calendarCoverageAllowed(now, now + calendarCoverageMaxMs + 1, 0)).toBe(false);
        expect(calendarCoverageAllowed(now, now + 86_400_000, calendarBusyIntervalLimit + 1)).toBe(false);
        expect(calendarIntervalWithin(now, now + 3_600_000, now + 60_000, now + 120_000)).toBe(true);

        // Half-open interval overlap and incomplete coverage never implies free.
        expect(calendarIntervalsOverlap(100, 200, 150, 250)).toBe(true);
        expect(calendarIntervalsOverlap(100, 200, 200, 300)).toBe(false);
        expect(calendarSignal(true, true, true)).toBe("CalendarBusy");
        expect(calendarSignal(true, false, true)).toBe("CalendarFree");
        expect(calendarSignal(true, false, false)).toBe("CalendarUnknown");
        expect(calendarSignal(false, false, true)).toBe("CalendarUnknown");
        expect(lawCalendarIncompleteCoverageIsNeverFree(true, false)).toBe(true);

        // Fresh signed bridge proofs, disable-wins tie-breaking, and active-seat preload filtering.
        expect(calendarBridgeProofCurrent(true, true, true, now - 10_000, now + 10_000, now)).toBe(true);
        expect(calendarBridgeProofCurrent(true, true, false, now - 10_000, now + 10_000, now)).toBe(false);
        expect(lawCalendarBridgeProofNeedsExactOwner(true, true, now - 10_000, now + 10_000, now)).toBe(true);
        expect(calendarBridgeOwnerAllowed(true, true, true)).toBe(true);
        expect(calendarBridgeOwnerAllowed(false, true, true)).toBe(false);
        expect(calendarPreferenceMayApply(100, 100, false, true)).toBe(true);
        expect(calendarPreferenceMayApply(100, 100, true, false)).toBe(false);
        expect(calendarPreloadSeatAllowed("yes", true, false)).toBe(true);
        expect(calendarPreloadSeatAllowed("dropped", false, false)).toBe(false);

        // F7 source collection and suggestion review state machines.
        expect(sourceInv(sourceInitial)).toBe(true);
        expect(collectionReceiptLimit).toBe(16);
        expect(canStartSourceCollection(sourceInitial)).toBe(true);
        const s1 = startSourceCollection(sourceInitial, true, true);
        expect(sourceInv(s1)).toBe(true);
        expect(canReadCollectionTurn(s1)).toBe(true);
        const s2 = readCollectionTurn(s1, true);
        expect(canReadLiveSourceConsent(s2)).toBe(true);
        const s3 = readLiveSourceConsent(s2, true, true);
        expect(sourceUseAllowed(true, true)).toBe(true);
        expect(lawSourceUseNeedsCurrentEligibility(true)).toBe(true);
        expect(canReadCollectionReceipt(s3)).toBe(true);
        const s4 = readCollectionReceipt(s3, false, false);
        expect(sourceInv(s4)).toBe(true);
        expect(collectionRevisionIsOriginal(1)).toBe(true);
        expect(collectionPreviewUnchanged(true, true)).toBe(true);

        expect(reviewInv(reviewInitial)).toBe(true);
        expect(maxSuggestions).toBe(10);
        expect(reviewBeforeExpiry(now, now + 60_000)).toBe(true);
        expect(lawDeadlineDoesNotIncludeExpiry(now)).toBe(true);
        expect(observedTimeAllowed(false, now - 1_000, now)).toBe(true);
        expect(lawFutureGmailRefused(now)).toBe(true);
        expect(canCheckBatch(reviewInitial)).toBe(true);
        const r1 = checkBatch(reviewInitial, true, true, true, 1, now, now + 60_000);
        expect(alwaysReviewNeedsEligibleBatch(r1)).toBe(true);
        expect(canCheckItems(r1)).toBe(true);
        const r2 = checkItems(r1, 2, true, true);
        expect(canReadCommand(r2)).toBe(true);
        const r3 = readCommand(r2, "AcceptVerb", true, true, false, false, true);
        expect(reviewInv(r3)).toBe(true);
        expect(alwaysActionNeedsBoundCommand(r3)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("calendarInvite.md (F17) issues short-lived owner-bound download links only for notified public bookings", async () => {
    const flow = defineStoryFlow({
      id: "qa-calendar-invite-f17",
      title: "Requested calendar invite eligibility and download expiry (F17)",
      stories: [
        'spec/calendarInvite.md, "Story: Add my booked meeting to my calendar"',
      ],
      run() {
        expect(calendarInviteLifetimeMs).toBe(15 * 60_000);
        expect(calendarInvitePath).toBe("/api/calendar/invite");

        expect(calendarMeetingEligible(true, true, true, true, true, 3_600_000)).toBe(true);
        expect(calendarMeetingEligible(false, true, true, true, true, 3_600_000)).toBe(false);
        expect(calendarMeetingEligible(true, true, true, false, true, 3_600_000)).toBe(false);
        expect(calendarMeetingEligible(true, true, true, true, false, 3_600_000)).toBe(false);
        expect(calendarMeetingEligible(true, true, true, true, true, 0)).toBe(false);
        expect(lawCalendarNeedsBookingNotice(true, true, true, true, 3_600_000)).toBe(true);

        expect(calendarChoice(0)).toBe("NoBooking");
        expect(calendarChoice(1)).toBe("PickBooking");
        expect(calendarChoice(2)).toBe("AskForBooking");

        const issuedAt = 1_000_000;
        const farStart = issuedAt + 3_600_000;
        const nearStart = issuedAt + 5 * 60_000;
        expect(calendarInviteExpiresAt(issuedAt, farStart)).toBe(issuedAt + calendarInviteLifetimeMs);
        expect(calendarInviteExpiresAt(issuedAt, nearStart)).toBe(nearStart);
        expect(lawCalendarLinkEndsByStartAndLifetime(issuedAt, farStart)).toBe(true);
        expect(lawCalendarLinkEndsByStartAndLifetime(issuedAt, nearStart)).toBe(true);

        const expiresAt = calendarInviteExpiresAt(issuedAt, farStart);
        expect(calendarDownloadAllowed(true, true, true, true, issuedAt + 60_000, expiresAt)).toBe(true);
        expect(calendarDownloadAllowed(false, true, true, true, issuedAt + 60_000, expiresAt)).toBe(false);
        expect(calendarDownloadAllowed(true, true, false, true, issuedAt + 60_000, expiresAt)).toBe(false);
        expect(calendarDownloadAllowed(true, true, true, false, issuedAt + 60_000, expiresAt)).toBe(false);
        expect(calendarDownloadAllowed(true, true, true, true, expiresAt, expiresAt)).toBe(false);
        expect(lawCalendarLinkExpires(true, true, true, true, expiresAt)).toBe(true);
        expect(lawCalendarLinkNeedsCurrentOwner(true, true, true, issuedAt + 60_000, expiresAt)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("bookedGroupReplacement.md and groupLateArrival.md (F18) keep booked meetings on track with fresh quorum review and late-arrival windows", async () => {
    const flow = defineStoryFlow({
      id: "qa-booked-group-replacement-f18",
      title: "Booked group replacement recovery and late-arrival coordination (F18)",
      stories: [
        'spec/bookedGroupReplacement.md, "Story: Get a fresh invitation after an underfilled booking closes"',
        'spec/groupLateArrival.md, "Story: Tell the other booked participants I am running late"',
      ],
      run() {
        // Replacement recovery triggers only on a pre-start withdrawal leaving 2 of 3 booked in an ordinary plan.
        expect(canTryGroupReplacement(eligibleSource)).toBe(true);
        expect(canTryGroupReplacement({ ...eligibleSource, ownWithdrawal: false })).toBe(false);
        expect(canTryGroupReplacement({ ...eligibleSource, future: false })).toBe(false);
        expect(canTryGroupReplacement({ ...eligibleSource, remainingBooked: 1 })).toBe(false);
        expect(canTryGroupReplacement({ ...eligibleSource, quorum: 4 })).toBe(false);
        expect(lawRecoveryRequiresAPreStartWithdrawal(eligibleSource)).toBe(true);

        // Reviewed alternate must be fresh on the bench and never previously involved.
        expect(mayOfferReviewedAlternate(true, true, true, false)).toBe(true);
        expect(mayOfferReviewedAlternate(true, true, true, true)).toBe(false);
        expect(mayOfferReviewedAlternate(false, true, true, false)).toBe(false);

        // Replacement slot cannot move earlier than the original slot.
        const orig = 10_000_000;
        expect(viableReplacementSlot(orig, orig, orig - 1_000, orig + 86_400_000, true)).toBe(true);
        expect(viableReplacementSlot(orig - 1, orig, orig - 1_000, orig + 86_400_000, true)).toBe(false);
        expect(lawAnEarlierSlotCannotReplaceTheBooking(orig - 1, orig, orig - 1_000, orig + 86_400_000, true)).toBe(true);

        // Fresh review, delivered probe, and all 3 separate acceptances required.
        expect(recoveryPlanCanProceed(true, true, true)).toBe(true);
        expect(recoveryPlanCanProceed(false, true, true)).toBe(false);
        expect(replacementAnswerAllowed(true, true, orig + 5_000, orig + 1_000)).toBe(true);
        expect(replacementAnswerAllowed(true, false, orig + 5_000, orig + 1_000)).toBe(false);
        expect(replacementAnswerAllowed(true, true, orig + 500, orig + 1_000)).toBe(false);
        expect(lawAnswerNeedsItsDeliveredReplacement(true, orig + 5_000, orig + 1_000)).toBe(true);
        expect(bookReplacementPlan(true, 3, 3)).toBe(true);
        expect(bookReplacementPlan(true, 2, 3)).toBe(false);
        expect(bookReplacementPlan(false, 3, 3)).toBe(false);
        expect(lawReplacementNeedsFreshReviewAndQuorum(true, 3, 3)).toBe(true);

        // Late-arrival logistics window and roster checks (F18).
        expect(lateArrivalLeadMs).toBe(60 * 60_000);
        expect(lateArrivalGraceMs).toBe(30 * 60_000);
        expect(lateArrivalMinimumRoster).toBe(3);
        expect(lateArrivalNotice).toBe("Someone in your group is running late.");
        expect(lateArrivalPairNotice).toBe("The person you are meeting is running late.");
        expect(lateArrivalWindow(30 * 60_000)).toBe(true);
        expect(lateArrivalWindow(90 * 60_000)).toBe(false);
        expect(lateArrivalReportTimeCurrent(15 * 60_000, orig, orig + 1_000)).toBe(true);
        expect(lateArrivalBookingReceiptCurrent(true, orig - 60_000, orig)).toBe(true);
        expect(lawLateArrivalCannotPrecedeBookingReceipt(true, orig + 1_000, orig)).toBe(true);
        expect(lateArrivalIsPair(false, false, 2)).toBe(true);
        expect(lateArrivalRosterReady(false, 3)).toBe(true);
        expect(lateArrivalRosterReady(false, 2)).toBe(false);
        expect(lawLateArrivalGroupCannotUsePairRoster(true, false)).toBe(true);
        expect(lawLateArrivalPairNeedsBoth(1)).toBe(true);
        expect(lateArrivalBookingCurrent(true, true, true, true, false, 3, 15 * 60_000)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("accountPrivacy.md (F24) enforces app-scoped leave, account erasure, owner data reads, and support export windows", async () => {
    const flow = defineStoryFlow({
      id: "qa-account-privacy-f24",
      title: "App-scoped leave, account erasure, and support export/delete rules (F24)",
      stories: [
        'spec/accountPrivacy.md, "Story: Leave one app and keep my other memberships"',
        'spec/accountPrivacy.md, "Story: Erase my account"',
        'spec/accountPrivacy.md, "Story: Read my own app data"',
        'spec/accountPrivacy.md, "Story: Staff carry out an export or erasure request sent to support"',
      ],
      run() {
        expect(privacyInv(privacyInitial)).toBe(true);
        expect(privacySupportReasonMin).toBe(5);
        expect(privacySupportReasonMax).toBe(500);
        expect(privacySupportWindowMs).toBe(1_800_000);

        expect(hasScopedMembership(true, true, false)).toBe(true);
        expect(hasScopedMembership(true, true, true)).toBe(false);
        expect(phoneConsentBindingCurrent("p1", "p1", false, 1_000, 2_000)).toBe(true);
        expect(phoneConsentBindingCurrent("p1", "p1", false, 1_000, 1_000)).toBe(true);
        expect(phoneConsentBindingCurrent("p1", "p1", false, 1_000, 999)).toBe(false);
        expect(phoneConsentBindingCurrent("p1", "p2", false, 1_000, 2_000)).toBe(false);
        expect(phoneConsentBindingCurrent("p1", "p1", true, 1_000, 2_000)).toBe(false);
        expect(appLeaveMemberCurrent("m1", "m1", 1_000, 2_000)).toBe(true);
        expect(lawConsentCannotPredatePhoneBinding("p1", 3_000, 2_000)).toBe(true);

        expect(canBeginPrivacyRequest(privacyInitial)).toBe(true);
        const leaveReq = beginPrivacyRequest(privacyInitial, "LeaveApp");
        expect(privacyInv(leaveReq)).toBe(true);
        expect(canRecordLeaveConsent(leaveReq)).toBe(true);
        const consented = recordLeaveConsent(leaveReq, true, true);
        expect(privacyInv(consented)).toBe(true);
        expect(canRecordAppForget(consented)).toBe(true);
        const forgotten = recordAppForget(consented);
        expect(privacyInv(forgotten)).toBe(true);

        const eraseReq = beginPrivacyRequest(privacyInitial, "DeleteAccount");
        expect(privacyInv(eraseReq)).toBe(true);
        expect(eraseReq.operation).toBe("DeleteAccount");
      },
    });
    await flow.run(undefined);
  });
});
