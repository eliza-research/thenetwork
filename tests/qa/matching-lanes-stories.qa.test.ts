import { describe, expect, test } from "vitest";
import {
  friendsCandidateCanMeet,
  friendsSeatFitsFormat,
} from "../../packages/core/src/generated/friendsPlanningSeats.ts";
import {
  differentPlanWindow,
  earlyPlanWindow,
  friendPlanProbeDeliveryPrefix,
  lastPlanWindow,
  latePlanWindow,
  noFriendsPlanWindow,
} from "../../packages/core/src/generated/friendsPlanTimeChoice.ts";
import {
  canBeginCrewOffers,
  friendCountsProbedProposal,
  friendCountsProposal,
  initial as friendsWeekInitial,
  inv as friendsWeekInv,
} from "../../packages/core/src/generated/friendsWeek.ts";
import {
  canStartSearch,
  initial as groupFormInitial,
  inv as groupFormInv,
  startSearch,
} from "../../packages/core/src/generated/groupFormation.ts";
import { groupHostEligible } from "../../packages/core/src/generated/groupHost.ts";
import {
  lateArrivalGraceMs,
  lateArrivalLeadMs,
  lateArrivalMinimumRoster,
} from "../../packages/core/src/generated/groupLateArrival.ts";
import {
  budgetReached,
  inCooldown,
} from "../../packages/core/src/generated/matchingBudgets.ts";
import { matchingHistoryOutcome } from "../../packages/core/src/generated/matchingHistory.ts";
import {
  laneLimits,
  laneShape,
  laneSidesCompatible,
  standingCeiling,
} from "../../packages/core/src/generated/matchLane.ts";
import {
  rescheduleBookingSelected,
  rescheduleDraftLifetimeMs,
  rescheduleTimeEligible,
} from "../../packages/core/src/generated/meetingReschedule.ts";
import {
  bookingNoticeRetryMs,
  confirmationWindowHours,
  confirmationWindowMs,
  dayBeforeReminderEndMs,
  dayBeforeReminderStartMs,
  initial as settlementInitial,
  nearMeetingReminderLeadMs,
} from "../../packages/core/src/generated/meetingSettlement.ts";
import {
  activeArrivalEndDeltaMin,
  activeArrivalStartDeltaMin,
  meetupPhase as arrivalMeetupPhase,
  preBriefStartDeltaMin,
} from "../../packages/core/src/generated/meetupArrival.ts";
import {
  canAttendEventOrCoattend,
  lawMeetupPhasePartition,
  meetupPhase as coordMeetupPhase,
} from "../../packages/core/src/generated/meetupCoordination.ts";
import {
  canStartProbing,
  initial as oppInitial,
  inv as oppInv,
  startProbing,
} from "../../packages/core/src/generated/opportunityLifecycle.ts";
import {
  closedOpportunityRowStale,
  duePolicy,
  livePolicy,
} from "../../packages/core/src/generated/outboundAdmission.ts";
import {
  canRecordAcceptance,
  initial as receiptInitial,
  inv as receiptInv,
  receiptRank,
  recordAcceptance,
} from "../../packages/core/src/generated/outboundReceipt.ts";
import {
  inviteBudgetDayMs,
  personDailyCap,
  reengagementSilenceMs,
  unansweredInviteLimit,
  unansweredInviteWaitMs,
} from "../../packages/core/src/generated/outreachPolicy.ts";
import {
  peonSearchDraftMs,
  peonSearchHorizonDays,
  peonSearchOwner,
} from "../../packages/core/src/generated/peonCandidateSearch.ts";
import {
  bookedNeedsSyntheticAcceptance,
  bookedOccupies,
  initial as peonCapInitial,
  inv as peonCapInv,
} from "../../packages/core/src/generated/peonCapacity.ts";
import {
  peonCofounderMayPair,
  peonCofounderMayProfile,
} from "../../packages/core/src/generated/peonCofounder.ts";
import {
  gigDailyMaxCents,
  gigDailyMinCents,
  gigFixedMaxCents,
  gigFixedMinCents,
  gigHourlyMaxCents,
  gigHourlyMinCents,
  gigSlotsMax,
  gigSlotsMin,
} from "../../packages/core/src/generated/peonGig.ts";
import {
  hireAnswerAllowed,
  hireContactAllowed,
  hireEvidenceCurrent,
} from "../../packages/core/src/generated/peonHireDispatch.ts";
import {
  photoSubjectAllowed,
  textPhotoLineAllowed,
  uploadMaxBytes,
  uploadMaxPerPerson,
} from "../../packages/core/src/generated/photoPolicy.ts";
import {
  canScreenSubject,
  initial as photoRatingInitial,
  inv as photoRatingInv,
  screenSubject,
} from "../../packages/core/src/generated/photoRating.ts";
import {
  canCheckSelection,
  checkSelection,
  initial as photoRelayInitial,
  inv as photoRelayInv,
  relayItemTtlMs,
} from "../../packages/core/src/generated/photoRelayReview.ts";
import {
  beginUpload,
  canBeginUpload,
  initial as photoRetInitial,
  inv as photoRetInv,
  photoChangeStaleMs,
} from "../../packages/core/src/generated/photoRetention.ts";
import {
  initial as uploadLinkInitial,
  inv as uploadLinkInv,
  photoUploadLinksPerDay,
  photoUploadLinkTtlMs,
  uploadLinkDailyLimitReached,
} from "../../packages/core/src/generated/photoUploadLink.ts";
import {
  quietEndAfterText,
  quietStartAfterText,
  withinQuietHours,
} from "../../packages/core/src/generated/quietHours.ts";
import {
  lawDeclinedComesFirst,
  lawHeldGetsNothingAboutAnother,
  lawOptedOutIsNeverEligible,
} from "../../packages/core/src/generated/recipientEligibility.ts";
import {
  privateRelayRequestAddressed,
  privateRelayRequestAllowed,
  relayConsentStale,
} from "../../packages/core/src/generated/relayDecision.ts";
import {
  alwaysClearedExactlyAfterAPass,
  canRecordVerdict,
  initial as relayLifeInitial,
  inv as relayLifeInv,
  recordVerdict,
} from "../../packages/core/src/generated/relayLifecycle.ts";
import {
  canConfigureAssignment,
  configureAssignment,
  initial as slopAssignInitial,
  inv as slopAssignInv,
} from "../../packages/core/src/generated/slopAssignment.ts";
import {
  slopDatePairAllowed,
  slopDateProfilesAllowed,
} from "../../packages/core/src/generated/slopDatePlan.ts";
import {
  initial as slopOnboardInitial,
  inv as slopOnboardInv,
  slopRadiusMilesInBounds,
  slopSelfShorthandAllowed,
} from "../../packages/core/src/generated/slopOnboarding.ts";
import {
  canPivotSuggestion,
  clampSuggestionScore,
  computeDensityTier,
  maxSuggestionPivots,
  nextSuggestionAction,
} from "../../packages/core/src/generated/suggestionFlow.ts";
import {
  venueBookingLinkAllowed,
  venueBookingLinkMayDeliver,
} from "../../packages/core/src/generated/venueBookingLink.ts";
import {
  fairMidpointCostScaled,
  fairMidpointNetCostScaled,
  isWithinTravelLimit,
} from "../../packages/core/src/generated/venueSelection.ts";
import { DAY } from "../../packages/core/src/index.ts";
import { Mini } from "../../packages/network/test/mini.ts";
import { defineStoryFlow } from "./qa-helpers.ts";

describe("Matching, Outreach, Venues, Groups, Friends, Slop, Peon, and Photo Policy Story QA", () => {
  test("matchLane, matchingBudgets, matchingHistory, and opportunityLifecycle govern lane symmetry, budgets, and review-before-probe", async () => {
    const flow = defineStoryFlow({
      id: "qa-matching-lanes-budgets-lifecycle",
      title: "Match lanes, participation budgets, history outcomes, and opportunity lifecycle",
      stories: [
        'spec/matchLane.md, "Story: Peers meet as equals"',
        'spec/matchLane.md, "Story: Two sides meet across a role"',
        'spec/matchLane.md, "Story: Each app offers its own lanes"',
        'spec/matchLane.md, "Story: Friendship lanes offer teen introductions"',
        `spec/matchingBudgets.md, "Story: Respect a member's participation limits"`,
        'spec/matchingBudgets.md, "Story: Wait after a decline or negative feedback"',
        'spec/matchingHistory.md, "Story: Use what each invitee did"',
        'spec/opportunityLifecycle.md, "Story: Review a proposal before contacting anyone"',
      ],
      run() {
        expect(standingCeiling).toBeGreaterThan(0);
        expect(laneShape("Friend")).toBe("Peers");
        expect(laneLimits("Friend")).toBeDefined();
        expect(laneSidesCompatible("Friend", "Peer", "Peer")).toBe(true);
        expect(laneSidesCompatible("Hire", "Offering", "Seeking")).toBe(true);
        expect(laneSidesCompatible("Hire", "Offering", "Offering")).toBe(false);

        expect(budgetReached(2, 1, 3)).toBe(true);
        expect(budgetReached(1, 1, 3)).toBe(false);
        expect(inCooldown(1500, true, 1000, 1000)).toBe(true);
        expect(inCooldown(2000, true, 1000, 1000)).toBe(false);
        expect(matchingHistoryOutcome(true, false, false, false, false)).toBeTruthy();

        expect(oppInv(oppInitial)).toBe(true);
        expect(canStartProbing(oppInitial, false, true)).toBe(false);
        expect(canStartProbing(oppInitial, true, true)).toBe(true);
        const probing = startProbing(oppInitial, true, true);
        expect(oppInv(probing)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("two people agree on a time before the booking is revealed and cancellation survives restart", async () => {
    const flow = defineStoryFlow({
      id: "qa-pair-time-booking-cancellation",
      title: "Booking after both people accept and one cancellation after restart",
      stories: ['spec/opportunityLifecycle.md, "Story: Book and conclude a proposal that comes together"'],
      async run() {
        const ids = ["ari", "blair"];
        const pair = new Mini(ids.map(id => ({
          id, name: id === "ari" ? "Ari Hale" : "Blair West", age: 30, area: "Greenpoint",
          interests: ["climbing", "hiking"], skills: ["belaying"],
        })), { plans: false, growth: false });
        await pair.onboard(...ids);
        const id = pair.propose(ids);
        const proposal = () => pair.net.exportState().opps.find(o => o.id === id);
        const recipients = (type: string) => pair.sent.filter(s => s.meta.proposalId === id && s.meta.type === type).map(s => s.to).sort();
        expect(await pair.runUntil(() => pair.probed("ari"), DAY)).toBe(true);
        await pair.say("ari", "yes");
        expect(proposal()?.stage).toBe("probing");
        expect(proposal()?.status).toContainEqual(["ari", "available"]);
        expect(recipients("proposal")).toEqual([]);
        expect(pair.meetings).toHaveLength(0);
        await pair.answerProbes(["blair"]);
        pair.restart();
        const booking = proposal();
        expect(booking?.stage).toBe("scheduled");
        expect(booking?.status).toEqual(expect.arrayContaining(ids.map(member => [member, "yes"])));
        expect(booking?.meetingAt).toBeGreaterThan(pair.clock.now());
        expect(booking?.bookedTold?.toSorted()).toEqual(ids);
        expect(recipients("proposal")).toEqual(ids);
        await pair.say("ari", "I can't make it.");
        pair.restart();
        expect(proposal()).toMatchObject({ stage: "closed", closedFrom: "scheduled" });
        expect(recipients("cancellation")).toEqual(["blair"]);
        expect(recipients("proposal")).toEqual(ids);
      },
    });
    await flow.run(undefined);
  });

  test("outreachPolicy, quietHours, outboundAdmission, outboundReceipt, recipientEligibility, and relay rules enforce consent and quiet hours", async () => {
    const flow = defineStoryFlow({
      id: "qa-outreach-quiet-outbound-relay",
      title: "Outreach caps, quiet hours, outbound admission/receipts, recipient eligibility, and relays",
      stories: [
        'spec/outreachPolicy.md, "Story: Limit unsolicited messages across apps"',
        'spec/outreachPolicy.md, "Story: Pause new offers after two unanswered invitations"',
        'spec/outreachPolicy.md, "Story: Keep minors out of introductions and recruiting"',
        'spec/outreachPolicy.md, "Story: Hear when someone I invited joins"',
        'spec/quietHours.md, "Story: Avoid unsolicited messages during quiet hours"',
        'spec/outboundAdmission.md, "Story: Recheck a queued message at send time"',
        'spec/outboundReceipt.md, "Story: Know whether a queued message reached the provider"',
        'spec/recipientEligibility.md, "Story: Contact only a member who can get this message now"',
        'spec/relayDecision.md, "Story: Share only the item I approved"',
        'spec/relayDecision.md, "Story: Keep unsafe items from reaching a match"',
        'spec/relayDecision.md, "Story: Relay only to the match I named"',
        'spec/relayDecision.md, "Story: End the thread after a bad meeting"',
        'spec/relayLifecycle.md, "Story: Decide and deliver a selected relay item"',
      ],
      run() {
        expect(personDailyCap).toBeGreaterThan(0);
        expect(inviteBudgetDayMs).toBeGreaterThan(0);
        expect(unansweredInviteLimit).toBe(2);
        expect(unansweredInviteWaitMs).toBeGreaterThan(0);
        expect(reengagementSilenceMs).toBeGreaterThan(0);

        expect(withinQuietHours(23, 22, 8)).toBe(true);
        expect(withinQuietHours(14, 22, 8)).toBe(false);
        expect(quietStartAfterText(22, 21, true)).toBe(21);
        expect(quietStartAfterText(22, 21, false)).toBe(22);
        expect(quietEndAfterText(8, 9, true)).toBe(9);
        expect(quietEndAfterText(8, 9, false)).toBe(8);

        expect(closedOpportunityRowStale(true, false)).toBe(true);
        expect(closedOpportunityRowStale(true, true)).toBe(false);
        expect(duePolicy(true)).not.toBe(duePolicy(false));
        expect(livePolicy(true)).not.toBe(livePolicy(false));

        expect(receiptInv(receiptInitial)).toBe(true);
        expect(receiptRank("ProviderDelivered")).toBeGreaterThan(receiptRank("ProviderAccepted"));
        expect(canRecordAcceptance(receiptInitial, "ProviderSent")).toBe(true);
        expect(receiptInv(recordAcceptance(receiptInitial, "ProviderSent"))).toBe(true);

        expect(lawOptedOutIsNeverEligible("probe", false, true, false, false, false, false, false, false)).toBe(true);
        expect(lawDeclinedComesFirst("probe", false, true, false, false, false)).toBe(true);
        expect(lawHeldGetsNothingAboutAnother("probe", false, true, false, false)).toBe(true);

        expect(relayConsentStale(1000, 1500, 1000)).toBe(false);
        expect(relayConsentStale(1000, 2500, 1000)).toBe(true);
        expect(relayConsentStale(2000, 1500, 1000)).toBe(true);
        expect(privateRelayRequestAllowed(false, false)).toBe(true);
        expect(privateRelayRequestAllowed(true, false)).toBe(false);
        expect(privateRelayRequestAllowed(false, true)).toBe(false);
        expect(privateRelayRequestAddressed(true, false)).toBe(true);
        expect(privateRelayRequestAddressed(true, true)).toBe(false);

        expect(relayLifeInv(relayLifeInitial)).toBe(true);
        expect(canRecordVerdict(relayLifeInitial)).toBe(true);
        const passed = recordVerdict(relayLifeInitial, "Pass");
        expect(relayLifeInv(passed)).toBe(true);
        expect(alwaysClearedExactlyAfterAPass(passed)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("venueSelection, venueBookingLink, suggestionFlow, groupFormation, groupHost, groupLateArrival, meetingSettlement, meetingReschedule, meetupArrival, and meetupCoordination", async () => {
    const flow = defineStoryFlow({
      id: "qa-venues-suggestions-groups-meetings",
      title: "Venue travel/midpoint scoring, booking links, suggestions, groups, settlement, reschedules, and arrivals",
      stories: [
        'spec/venueSelection.md, "Story: Bound travel time and score fair midpoints"',
        'spec/venueSelection.md, "Story: Enforce hard venue eligibility and attendee red lines"',
        'spec/venueSelection.md, "Story: Maintain catalog freshness, closure quarantine, and deterministic venue scores"',
        'spec/venueBookingLink.md, "Story: Find the venue’s booking page for my meeting"',
        'spec/suggestionFlow.md, "Story: Bound suggestion pivots and prevent repeats"',
        'spec/suggestionFlow.md, "Story: Route local supply by density and enforce date activity red lines"',
        'spec/suggestionFlow.md, "Story: Score venues with mode-specific weights"',
        'spec/groupFormation.md, "Story: Form a compatible group and keep eligible backups"',
        'spec/groupFormation.md, "Story: Grow circles that fit and keep crews together"',
        'spec/groupHost.md, "Story: A group that needs a host gets an eligible host"',
        'spec/groupLateArrival.md, "Story: Tell the other booked participants I am running late"',
        'spec/meetingSettlement.md, "Story: Confirm a booked meeting after the details arrive"',
        'spec/meetingSettlement.md, "Story: Hear about a booked meeting the day before"',
        'spec/meetingSettlement.md, "Story: Check whether a booked participant is still coming"',
        'spec/meetingSettlement.md, "Story: Ask for feedback and close attendance once"',
        'spec/meetingSettlement.md, "Story: Choose a report or a block after a meeting that went wrong"',
        'spec/meetingReschedule.md, "Story: Change the time only when everyone agrees"',
        'spec/meetupArrival.md, "Story: Track arrival phases and gate arrival relays safely"',
        'spec/meetupArrival.md, "Story: Escalate no-shows and pivot to a verified backup venue"',
        'spec/meetupCoordination.md, "Story: Coordinate safe on-site arrivals and backup pivots"',
        'spec/meetupCoordination.md, "Story: Protect anchor failover, quorum cutoffs, and follow-up limits"',
      ],
      run() {
        expect(isWithinTravelLimit(15, 25)).toBe(true);
        expect(isWithinTravelLimit(26, 25)).toBe(false);
        expect(isWithinTravelLimit(-1, 25)).toBe(false);
        const midpoint = fairMidpointCostScaled(20, 14);
        expect(midpoint).toBeGreaterThan(0);
        expect(fairMidpointNetCostScaled(20, 14, 10)).toBeLessThanOrEqual(midpoint);

        expect(venueBookingLinkAllowed(true, true, true, true, true)).toBe(true);
        expect(venueBookingLinkAllowed(true, true, true, false, true)).toBe(false);
        expect(venueBookingLinkMayDeliver(true, true, true, true)).toBe(true);
        expect(venueBookingLinkMayDeliver(true, false, true, true)).toBe(false);

        expect(maxSuggestionPivots).toBeGreaterThan(0);
        expect(clampSuggestionScore(150, 0, 100)).toBe(100);
        expect(canPivotSuggestion(0, false, false)).toBe(true);
        expect(canPivotSuggestion(maxSuggestionPivots, false, false)).toBe(false);
        expect(canPivotSuggestion(0, true, false)).toBe(false);
        expect(nextSuggestionAction(0, 3)).toBeTruthy();
        expect(computeDensityTier("friends", 25)).toBeTruthy();

        expect(groupFormInv(groupFormInitial)).toBe(true);
        expect(canStartSearch(groupFormInitial, false)).toBe(false);
        expect(canStartSearch(groupFormInitial, true)).toBe(true);
        expect(groupFormInv(startSearch(groupFormInitial, true, false))).toBe(true);
        expect(groupHostEligible(true, false, true)).toBe(true);
        expect(groupHostEligible(true, false, false)).toBe(false);
        expect(lateArrivalLeadMs).toBeGreaterThan(0);
        expect(lateArrivalGraceMs).toBeGreaterThan(0);
        expect(lateArrivalMinimumRoster).toBeGreaterThanOrEqual(2);

        expect(settlementInitial).toBeDefined();
        expect(confirmationWindowHours).toBeGreaterThan(0);
        expect(confirmationWindowMs).toBeGreaterThan(0);
        expect(dayBeforeReminderStartMs).toBeGreaterThan(dayBeforeReminderEndMs);
        expect(nearMeetingReminderLeadMs).toBeGreaterThan(0);
        expect(bookingNoticeRetryMs).toBeGreaterThan(0);

        expect(rescheduleDraftLifetimeMs).toBeGreaterThan(0);
        expect(rescheduleBookingSelected(1)).toBe(true);
        expect(rescheduleBookingSelected(0)).toBe(false);
        expect(rescheduleBookingSelected(2)).toBe(false);
        expect(rescheduleTimeEligible(1000, 5000, 9000, 2000, true)).toBe(true);
        expect(rescheduleTimeEligible(1000, 5000, 2500, 2000, true)).toBe(false);

        expect(preBriefStartDeltaMin).toBeLessThan(activeArrivalStartDeltaMin);
        expect(activeArrivalEndDeltaMin).toBeGreaterThan(activeArrivalStartDeltaMin);
        expect(arrivalMeetupPhase(0, true)).toBeTruthy();
        expect(coordMeetupPhase(0)).toBeTruthy();
        expect(lawMeetupPhasePartition(0)).toBe(true);
        expect(canAttendEventOrCoattend(24, false, false)).toBe(true);
        expect(canAttendEventOrCoattend(16, true, false)).toBe(false);
        expect(canAttendEventOrCoattend(16, false, true)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("friends, slop, peon, and photo policy stories enforce per-app matching, seating, gig bounds, and photo safeguards", async () => {
    const flow = defineStoryFlow({
      id: "qa-friends-slop-peon-photos",
      title: "Friends planning, Slop dating, Peon hiring/gigs/cofounders, and photo policy/relay/retention",
      stories: [
        'spec/friendsWeek.md, "Story: Find time with familiar people or meet someone nearby"',
        'spec/friendsPlanningSeats.md, "Story: Use a seat only for a plan it can serve"',
        'spec/friendsPlanTimeChoice.md, "Story: Choose a time privately with my activity partner"',
        'spec/slopAssignment.md, "Story: Assign a date proposal without filling a member’s inbox"',
        'spec/slopAssignment.md, "Story: Measure how many Slop members scammers reach"',
        'spec/slopDatePlan.md, "Story: Get a public date plan for a permitted match"',
        'spec/slopOnboarding.md, "Story: Review the information used for dating"',
        'spec/peonCandidateSearch.md, "Story: Tell Peon what work to look for"',
        'spec/peonCapacity.md, "Story: Reserve one opening for each candidate still in the hiring flow"',
        'spec/peonCofounder.md, "Story: Meet another member who wants a cofounder"',
        'spec/peonGig.md, "Story: Match verified adults to paid short-term gigs safely"',
        'spec/peonHireDispatch.md, "Story: Stay in charge of a Peon job search"',
        'spec/photoPolicy.md, "Story: Let slop use my photos for private matching"',
        'spec/photoRating.md, "Story: Keep a private rating only while its photos and authority are current"',
        'spec/photoRetention.md, "Story: Add and remove photos for private matching"',
        'spec/photoRelayReview.md, "Story: Let an automatic check clear each photo of my offer"',
        'spec/photoUploadLink.md, "Story: Add my photos with a private one-time link"',
      ],
      run() {
        expect(friendsWeekInv(friendsWeekInitial)).toBe(true);
        expect(friendCountsProposal(false)).toBe(true);
        expect(friendCountsProbedProposal(true, 1)).toBe(false);
        expect(typeof canBeginCrewOffers(friendsWeekInitial)).toBe("boolean");
        expect(friendsSeatFitsFormat(true, true, false)).toBe(false);
        expect(friendsSeatFitsFormat(true, true, true)).toBe(true);
        expect(friendsCandidateCanMeet(true, true)).toBe(true);
        expect(friendsCandidateCanMeet(true, false)).toBe(false);
        expect(noFriendsPlanWindow.start).toBeLessThan(earlyPlanWindow.start);
        expect(latePlanWindow.start).toBeGreaterThan(earlyPlanWindow.start);
        expect(lastPlanWindow.start).toBeGreaterThanOrEqual(latePlanWindow.start);
        expect(differentPlanWindow.start).toBeGreaterThan(noFriendsPlanWindow.start);
        expect(friendPlanProbeDeliveryPrefix.length).toBeGreaterThan(0);

        expect(slopAssignInv(slopAssignInitial)).toBe(true);
        expect(canConfigureAssignment(slopAssignInitial, 3, 2)).toBe(true);
        expect(slopAssignInv(configureAssignment(slopAssignInitial, 3, 2))).toBe(true);
        expect(slopDateProfilesAllowed(true, true, true, false)).toBe(true);
        expect(slopDateProfilesAllowed(true, false, true, false)).toBe(false);
        expect(slopDatePairAllowed(false, false)).toBe(true);
        expect(slopDatePairAllowed(true, false)).toBe(false);
        expect(slopDatePairAllowed(false, true)).toBe(false);
        expect(slopOnboardInv(slopOnboardInitial)).toBe(true);
        expect(slopSelfShorthandAllowed(true, false)).toBe(false);
        expect(slopRadiusMilesInBounds(10)).toBe(true);
        expect(slopRadiusMilesInBounds(0)).toBe(false);

        expect(peonSearchDraftMs).toBeGreaterThan(0);
        expect(peonSearchHorizonDays).toBeGreaterThan(0);
        expect(peonSearchOwner("peon", true, true, true, true)).toBe(true);
        expect(peonSearchOwner("peon", true, true, false, true)).toBe(false);
        expect(peonCapInv(peonCapInitial)).toBe(true);
        expect(bookedOccupies(true, false)).toBe(true);
        expect(bookedOccupies(true, true)).toBe(false);
        expect(bookedNeedsSyntheticAcceptance(true, false, false)).toBe(true);
        expect(bookedNeedsSyntheticAcceptance(true, false, true)).toBe(false);
        expect(peonCofounderMayProfile(true, false, true, true, true, true, true)).toBe(true);
        expect(peonCofounderMayProfile(true, true, true, true, true, true, true)).toBe(false);
        expect(peonCofounderMayPair(true, true, true, false, false)).toBe(true);
        expect(peonCofounderMayPair(true, true, false, false, true)).toBe(false);
        expect(peonCofounderMayPair(true, true, false, true, true)).toBe(true);
        expect(gigFixedMaxCents).toBeGreaterThan(gigFixedMinCents);
        expect(gigHourlyMaxCents).toBeGreaterThan(gigHourlyMinCents);
        expect(gigDailyMaxCents).toBeGreaterThan(gigDailyMinCents);
        expect(gigSlotsMax).toBeGreaterThanOrEqual(gigSlotsMin);
        expect(hireEvidenceCurrent(true, true, true, true, true)).toBe(true);
        expect(hireEvidenceCurrent(false, true, true, true, true)).toBe(false);
        expect(hireContactAllowed(true, true, true, true, false, false, false)).toBe(false);
        expect(hireContactAllowed(true, true, true, true, false, true, false)).toBe(true);
        expect(hireAnswerAllowed(true, true, 200, 100, 250, 500)).toBe(true);
        expect(hireAnswerAllowed(true, false, 200, 100, 250, 500)).toBe(false);

        expect(uploadMaxBytes).toBeGreaterThan(0);
        expect(uploadMaxPerPerson).toBeGreaterThan(0);
        expect(textPhotoLineAllowed(false, false)).toBe(false);
        expect(textPhotoLineAllowed(false, true)).toBe(true);
        expect(photoSubjectAllowed(true, false)).toBe(true);
        expect(photoSubjectAllowed(false, false)).toBe(false);
        expect(photoRatingInv(photoRatingInitial)).toBe(true);
        expect(canScreenSubject(photoRatingInitial)).toBe(true);
        expect(photoRatingInv(screenSubject(photoRatingInitial, true))).toBe(true);
        expect(photoRetInv(photoRetInitial)).toBe(true);
        expect(photoChangeStaleMs).toBeGreaterThan(0);
        expect(canBeginUpload(photoRetInitial)).toBe(true);
        expect(photoRetInv(beginUpload(photoRetInitial, true, true))).toBe(true);
        expect(photoRelayInv(photoRelayInitial)).toBe(true);
        expect(relayItemTtlMs).toBeGreaterThan(0);
        expect(canCheckSelection(photoRelayInitial)).toBe(true);
        expect(photoRelayInv(checkSelection(photoRelayInitial, true, true))).toBe(true);
        expect(uploadLinkInv(uploadLinkInitial)).toBe(true);
        expect(photoUploadLinkTtlMs).toBeGreaterThan(0);
        expect(uploadLinkDailyLimitReached(photoUploadLinksPerDay)).toBe(true);
        expect(uploadLinkDailyLimitReached(0)).toBe(false);
      },
    });
    await flow.run(undefined);
  });
});
