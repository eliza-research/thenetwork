import { describe, expect, test } from "vitest";
import {
  currentConsentViewChanges,
  lawConsentCannotEnroll,
  lawSameConsentLeavesViewUnchanged,
} from "../../packages/core/src/generated/observatoryMemberConsent.ts";
import {
  closedProbeUpdate,
  heldMeetingMinimum,
  replacementRosterMode,
} from "../../packages/core/src/generated/observatoryRoster.ts";
import {
  acceptsFeedItem,
  canChangeView,
  canPublishSnapshot,
  changeView,
  deltaAction,
  initial as syncInitial,
  inv as syncInv,
  ownsLoad,
  publishSnapshot,
  startLoad,
} from "../../packages/core/src/generated/observatorySync.ts";
import {
  staffHistoryHasEarlier,
  staffHistoryPageSize,
} from "../../packages/core/src/generated/staffHistory.ts";
import {
  globalGrants,
  initial as permsInitial,
  inv as permsInv,
  scopedGrants,
  staffRevealMinuteChoices,
} from "../../packages/core/src/generated/staffPermissions.ts";
import {
  bindCard,
  canBindCard,
  initial as staffReviewInitial,
  inv as staffReviewInv,
  selectedReviewCard,
} from "../../packages/core/src/generated/staffReview.ts";
import {
  agentSignalDecisionAllowed,
  agentSignalEvidenceShown,
  carryTrustHoldOnAppLeave,
  durableStaffHoldSnapshotStatus,
  erasureKeepsStaffHold,
  initial as safetySvcInitial,
  inv as safetySvcInv,
  staffBanEnrollmentAllowed,
  staffSafetyActionReach,
  staffSafetySelectsTarget,
} from "../../packages/core/src/generated/staffSafetyService.ts";
import {
  lawHiddenSourceCannotMatch,
  staffSearchHitVisible,
} from "../../packages/core/src/generated/staffSearch.ts";
import {
  alwaysAddressHoldsNoTokenAfterOpening,
  canOpenConsole,
  initial as signInInitial,
  inv as signInInv,
  openConsole,
  staffSignInDistinctMethodsForSecondFactor,
} from "../../packages/core/src/generated/staffSignIn.ts";
import { defineStoryFlow } from "./qa-helpers.ts";

describe("Observatory Staff Permissions, Sign-In, Safety Service, and Sync Story QA", () => {
  test("staffPermissions.md and staffSignIn.md enforce role scoping, token scrubbing, and SSO gating", async () => {
    const flow = defineStoryFlow({
      id: "qa-staff-permissions-and-signin",
      title: "Staff permissions scoping and single sign-on session binding",
      stories: [
        'spec/staffPermissions.md, "Story: Work within my assigned staff role"',
        'spec/staffPermissions.md, "Story: See only the detail my role permits"',
        'spec/staffPermissions.md, "Story: Take a gate or safety step in the console as myself"',
        'spec/staffSignIn.md, "Story: Sign in as myself"',
        'spec/staffSignIn.md, "Story: Keep my session bound to my roles"',
        'spec/staffSignIn.md, "Story: Start a console that holds real data only behind single sign-on"',
      ],
      run() {
        expect(permsInv(permsInitial)).toBe(true);
        expect(staffRevealMinuteChoices.length).toBeGreaterThan(0);
        expect(scopedGrants([], "ntwrk", true)).toEqual([]);
        expect(globalGrants([])).toEqual([]);

        expect(signInInv(signInInitial)).toBe(true);
        expect(staffSignInDistinctMethodsForSecondFactor).toBeGreaterThanOrEqual(2);
        expect(canOpenConsole(signInInitial)).toBe(true);
        const opened = openConsole(signInInitial, true);
        expect(signInInv(opened)).toBe(true);
        expect(alwaysAddressHoldsNoTokenAfterOpening(opened)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("staffSafetyService.md, staffReview.md, staffHistory.md, and staffSearch.md protect holds, bans, minor signals, and search privacy", async () => {
    const flow = defineStoryFlow({
      id: "qa-staff-safety-review-history-search",
      title: "Staff safety service holds/bans/signals, review card binding, history paging, and search visibility",
      stories: [
        'spec/staffSafetyService.md, "Story: Hold a member without exposing their other memberships"',
        'spec/staffSafetyService.md, "Story: Resolve a minor signal without dismissing a valid concern"',
        'spec/staffSafetyService.md, "Story: Apply a confirmed phone or person ban"',
        'spec/staffSafetyService.md, "Story: Route an agent signal to an accountable decision"',
        'spec/staffReview.md, "Story: Review the opportunity I selected"',
        'spec/staffHistory.md, "Story: Inspect a member or opportunity after a long history"',
        'spec/staffSearch.md, "Story: Find recent eligible conversation and system evidence"',
      ],
      run() {
        expect(safetySvcInv(safetySvcInitial)).toBe(true);
        expect(staffSafetySelectsTarget(true, false)).toBe(true);
        expect(staffSafetySelectsTarget(false, false)).toBe(false);
        expect(staffSafetySelectsTarget(false, true)).toBe(true);
        expect(staffSafetyActionReach(true, true)).toBe("all");
        expect(staffSafetyActionReach(false, true)).toBe("app");
        expect(durableStaffHoldSnapshotStatus("active", true)).toBe("restricted");
        expect(erasureKeepsStaffHold(false)).toBe(true);
        expect(erasureKeepsStaffHold(true)).toBe(false);
        expect(carryTrustHoldOnAppLeave(true, "hold")).toBe(true);
        expect(carryTrustHoldOnAppLeave(true, "watch")).toBe(false);
        expect(staffBanEnrollmentAllowed(true, true, true)).toBe(false);
        expect(staffBanEnrollmentAllowed(true, true, false)).toBe(true);
        expect(agentSignalDecisionAllowed(true, "SignalWaiting")).toBe(true);
        expect(agentSignalDecisionAllowed(false, "SignalWaiting")).toBe(false);
        expect(agentSignalDecisionAllowed(true, "SignalReviewed")).toBe(false);
        expect(agentSignalEvidenceShown(false, true)).toBe(false);
        expect(agentSignalEvidenceShown(true, true)).toBe(true);

        expect(staffReviewInv(staffReviewInitial)).toBe(true);
        expect(selectedReviewCard(["opp-1", "opp-2"], "opp-2", "")).toBe("opp-2");
        expect(canBindCard(staffReviewInitial, "opp-1")).toBe(true);
        expect(staffReviewInv(bindCard(staffReviewInitial, "opp-1"))).toBe(true);

        const memberPageSize = staffHistoryPageSize(true);
        expect(memberPageSize).toBeGreaterThan(0);
        expect(staffHistoryHasEarlier(memberPageSize + 1, true)).toBe(true);
        expect(staffHistoryHasEarlier(memberPageSize, true)).toBe(false);

        expect(staffSearchHitVisible(true, true)).toBe(true);
        expect(staffSearchHitVisible(false, true)).toBe(false);
        expect(lawHiddenSourceCannotMatch(true)).toBe(true);
      },
    });
    await flow.run(undefined);
  });

  test("observatoryMemberConsent.md, observatoryRoster.md, and observatorySync.md govern consent projections, rosters, and live deltas", async () => {
    const flow = defineStoryFlow({
      id: "qa-observatory-consent-roster-sync",
      title: "Observatory member consent view, roster replacement, and snapshot/delta synchronization",
      stories: [
        `spec/observatoryMemberConsent.md, "Story: F35 — Inspect a member's experience as staff"`,
        `spec/observatoryRoster.md, "Story: F35 — Inspect a member's experience as staff"`,
        'spec/observatorySync.md, "Story: See the selected app and mode"',
        'spec/observatorySync.md, "Story: Follow live updates without replaying changes"',
      ],
      run() {
        expect(currentConsentViewChanges(true, false, true)).toBe(true);
        expect(currentConsentViewChanges(true, true, true)).toBe(false);
        expect(currentConsentViewChanges(false, false, true)).toBe(false);
        expect(lawSameConsentLeavesViewUnchanged(true, false)).toBe(true);
        expect(lawConsentCannotEnroll(false, true)).toBe(true);

        expect(heldMeetingMinimum).toBeGreaterThanOrEqual(2);
        expect(replacementRosterMode(true, true, false)).toBeTruthy();
        expect(closedProbeUpdate(true, false)).toBe(false);
        expect(closedProbeUpdate(false, false)).toBe(true);

        expect(syncInv(syncInitial)).toBe(true);
        expect(canChangeView(syncInitial, "ntwrk", "live")).toBe(true);
        const switched = changeView(syncInitial, "ntwrk", "live");
        const loading = startLoad(switched);
        expect(ownsLoad(loading, loading.generation)).toBe(true);
        expect(canPublishSnapshot(loading, loading.generation, "ntwrk", "live")).toBe(true);
        const live = publishSnapshot(loading, loading.generation, "ntwrk", "live", 10);
        expect(syncInv(live)).toBe(true);
        expect(deltaAction(live, 11, false)).toBe("ApplyData");
        expect(deltaAction(live, 9, false)).toBe("DropDelta");
        expect(deltaAction(live, 10, false)).toBe("RefreshMetadata");
        expect(deltaAction(live, 13, false)).toBe("ReloadSnapshot");
        expect(acceptsFeedItem(true, 10, 11)).toBe(true);
        expect(acceptsFeedItem(true, 10, 10)).toBe(false);
      },
    });
    await flow.run(undefined);
  });
});
