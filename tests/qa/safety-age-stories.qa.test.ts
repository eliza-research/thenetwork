import { describe, expect, test } from "vitest";
import {
  initial as reviewInitial,
  inv as reviewInv,
  judgeCallDeadlineMs,
  judgeLeaseMs,
  judgeMinLeadMs,
  maxJudgeClaims,
} from "../../packages/core/src/generated/automatedReview.ts";
import {
  birthKeysWithinTwoYears,
  groupAgeAllowed,
  sidesAllowed,
  teenBarOnConflict,
  teenBirthGap,
  teenFriendMaxAge,
  teenFriendMinAge,
  teenReady,
  teenRosterMaximum,
} from "../../packages/core/src/generated/friendIntroAge.ts";
import {
  adultAge,
  ageInRange,
  ageOnDay,
  birthKeyUsable,
  confirmedUnderage,
  joinableAge,
  lowerAge,
  matchableAge,
  minMemberAge,
  signupAgeAt,
  verifiedBrowserBirthMayBeKept,
} from "../../packages/core/src/generated/memberAge.ts";
import {
  reviewLate,
  reviewRevisionCurrent,
} from "../../packages/core/src/generated/reviewDeadline.ts";
import {
  canMarkCaseHeld,
  canRecordCaseEvent,
  initial as safetyCaseInitial,
  inv as safetyCaseInv,
  liveCase,
  markCaseHeld,
  recordCaseEvent,
} from "../../packages/core/src/generated/safetyCase.ts";
import {
  isAdultOnlyFacet,
  isProtectedCulturalFacet,
  isWorkContext,
  maxActiveTagsPerMember,
  tagScopeFor,
} from "../../packages/core/src/generated/tagPolicy.ts";
import {
  lawOnByDefault,
  lawStopRecordTurnsItOff,
  teenIntrosStoredOn,
  teenMeetingFirstMinute,
  teenMeetingLastMinute,
  teenMeetingMs,
} from "../../packages/core/src/generated/teenIntroSwitch.ts";
import {
  contactExtractionRisk,
  holdScore,
  levelForScore,
  orElseIsThreat,
  watchScore,
} from "../../packages/core/src/generated/trustLevel.ts";
import { LeakGuard } from "../../packages/core/src/guard.ts";
import { ageSideOf, canBeMatched, canJoin, isMinor } from "../../packages/core/src/policy.ts";
import { defineStoryFlow } from "./qa-helpers.ts";

describe("Safety, Age Policy, Automated Review, and Teen Protection Story QA", () => {
  test("memberAge.md enforces join floor 13, adult floor 18, birth-date tracking, and youngest-reading-wins", async () => {
    const flow = defineStoryFlow({
      id: "qa-member-age-policy",
      title: "Member age eligibility, birth-date tracking, and adult transition",
      stories: [
        'spec/memberAge.md, "Story: Join at the eligible age"',
        'spec/memberAge.md, "Story: Take part in adult matching"',
        'spec/memberAge.md, "Story: Track age from a birth date"',
        'spec/memberAge.md, "Story: Move from private signup eligibility to adult access"',
      ],
      run() {
        expect(minMemberAge).toBe(13);
        expect(adultAge).toBe(18);
        expect(ageInRange(12)).toBe(true);
        expect(ageInRange(-1)).toBe(false);
        expect(ageInRange(151)).toBe(false);
        expect(joinableAge(12)).toBe(false);
        expect(joinableAge(13)).toBe(true);
        expect(matchableAge(17)).toBe(false);
        expect(matchableAge(18)).toBe(true);
        expect(confirmedUnderage(12)).toBe(true);
        expect(confirmedUnderage(13)).toBe(false);
        expect(canJoin(12)).toBe(false);
        expect(canJoin(13)).toBe(true);
        expect(isMinor(17)).toBe(true);
        expect(isMinor(18)).toBe(false);
        expect(canBeMatched(17)).toBe(false);
        expect(canBeMatched(18)).toBe(true);
        expect(lowerAge(24, 17)).toBe(17);
        expect(lowerAge(16, 22)).toBe(16);
        expect(ageOnDay(20080510, 20260509)).toBe(17);
        expect(ageOnDay(20080510, 20260510)).toBe(18);
        expect(birthKeyUsable(20080510, 20260510)).toBe(true);
        expect(verifiedBrowserBirthMayBeKept(true, 16)).toBe(true);
        expect(verifiedBrowserBirthMayBeKept(true, 12)).toBe(false);
        expect(verifiedBrowserBirthMayBeKept(false, 16)).toBe(false);
        expect(signupAgeAt(17, 2000, 1999)).toBe(17);
        expect(signupAgeAt(17, 2000, 2000)).toBe(18);
      },
    });
    await flow.run(undefined);
  });

  test("friendIntroAge.md and teenIntroSwitch.md enforce 13-18 two-year teen bounds, roster size <= 6, and instant kill switch", async () => {
    const flow = defineStoryFlow({
      id: "qa-teen-friend-and-switch",
      title: "Teen friendship age bounds, group eligibility, and teen intro kill switch",
      stories: [
        'spec/friendIntroAge.md, "Story: Introduce a minor for friendship only to people close in age"',
        'spec/teenIntroSwitch.md, "Story: Stop teen introductions at once"',
        'spec/teenIntroSwitch.md, "Story: Stop each teen item that no longer passes the rule"',
        'spec/teenIntroSwitch.md, "Story: Judge each teen introduction with the strict rubric"',
        'spec/teenIntroSwitch.md, "Story: Meet only in public in the daytime"',
        'spec/teenIntroSwitch.md, "Story: Share only interests in a teen introduction"',
      ],
      run() {
        expect(teenFriendMinAge).toBe(13);
        expect(teenFriendMaxAge).toBe(18);
        expect(teenBirthGap).toBe(20000);
        expect(teenRosterMaximum).toBe(6);

        expect(birthKeysWithinTwoYears(20100301, 20080301)).toBe(true);
        expect(birthKeysWithinTwoYears(20100301, 20080228)).toBe(false);
        expect(teenReady(true, false, false, false, false, false, false, true)).toBe(true);
        expect(teenReady(false, false, false, false, false, false, false, true)).toBe(false);
        expect(teenReady(true, true, false, false, false, false, false, true)).toBe(false);
        expect(teenReady(true, false, true, false, false, false, false, true)).toBe(false);
        expect(teenReady(true, false, false, false, false, false, false, false)).toBe(false);
        expect(teenReady(true, false, false, false, false, false, true, true)).toBe(false);
        expect(teenBarOnConflict(true, 17)).toBe(true);

        const minDay = 20261204;
        const maxDay = 20261204;
        const teen16 = ageSideOf({ age: 16, teenReady: true, ageCheckPassed: true, birthKey: 20100101 });
        const peer18 = ageSideOf({ age: 18, teenReady: true, ageCheckPassed: true, birthKey: 20080201 });
        const adult19 = ageSideOf({ age: 19, teenReady: true, ageCheckPassed: true, birthKey: 20070101 });
        expect(sidesAllowed(true, true, minDay, maxDay, teen16, peer18)).toBe(true);
        expect(sidesAllowed(true, true, minDay, maxDay, teen16, adult19)).toBe(false);
        expect(sidesAllowed(false, true, minDay, maxDay, teen16, peer18)).toBe(false);
        expect(groupAgeAllowed(true, true, minDay, maxDay, [teen16, peer18])).toBe(true);
        expect(groupAgeAllowed(true, true, minDay, maxDay, [teen16, adult19])).toBe(false);
        expect(groupAgeAllowed(true, false, minDay, maxDay, [teen16, peer18])).toBe(false);

        expect(teenIntrosStoredOn(true, false)).toBe(true);
        expect(teenIntrosStoredOn(true, true)).toBe(false);
        expect(teenIntrosStoredOn(false, false)).toBe(false);
        expect(lawOnByDefault(true)).toBe(true);
        expect(lawStopRecordTurnsItOff(true)).toBe(true);
        expect(teenMeetingFirstMinute).toBeGreaterThanOrEqual(0);
        expect(teenMeetingLastMinute).toBeGreaterThan(teenMeetingFirstMinute);
        expect(teenMeetingMs).toBeGreaterThan(0);
      },
    });
    await flow.run(undefined);
  });

  test("automatedReview.md and reviewDeadline.md enforce recorded approval deadlines and revision freshness", async () => {
    const flow = defineStoryFlow({
      id: "qa-automated-review-and-deadline",
      title: "Automated review approval gates and exclusive deadline enforcement",
      stories: [
        'spec/automatedReview.md, "Story: Contact a member only after a recorded approval"',
        'spec/reviewDeadline.md, "Story: Act on a proposal while review is open"',
      ],
      run() {
        expect(reviewInv(reviewInitial)).toBe(true);
        expect(maxJudgeClaims).toBeGreaterThan(0);
        expect(judgeLeaseMs).toBeGreaterThan(0);
        expect(judgeCallDeadlineMs).toBeGreaterThan(0);
        expect(judgeMinLeadMs).toBeGreaterThan(0);
        expect(reviewLate(1000, 1001)).toBe(false);
        expect(reviewLate(1001, 1001)).toBe(true);
        expect(reviewRevisionCurrent(3, 3)).toBe(true);
        expect(reviewRevisionCurrent(2, 3)).toBe(false);
      },
    });
    await flow.run(undefined);
  });

  test("safetyCase.md, trustLevel.md, tagPolicy.md, and LeakGuard enforce holds, trust escalation, lane tag firewalls, and canary protection", async () => {
    const flow = defineStoryFlow({
      id: "qa-safety-case-trust-tags",
      title: "Safety cases, trust thresholds, sensitive tag firewalls, and LeakGuard",
      stories: [
        'spec/safetyCase.md, "Story: Review a safety case without removing a hold by accident"',
        'spec/safetyCase.md, "Story: Get immediate safety guidance in a member conversation"',
        'spec/safetyCase.md, "Story: Block or report a person directly"',
        'spec/safetyCase.md, "Story: Resolve a report with its own disposition"',
        'spec/safetyCase.md, "Story: Clear a mistaken minor signal after checking ages"',
        'spec/trustLevel.md, "Story: Pause unsafe activity"',
        'spec/tagPolicy.md, "Story: Keep tags private when sensitive and firewalled by lane"',
      ],
      run() {
        expect(safetyCaseInv(safetyCaseInitial)).toBe(true);
        expect(canRecordCaseEvent(safetyCaseInitial)).toBe(true);
        const afterEvent = recordCaseEvent(safetyCaseInitial, false, false);
        expect(safetyCaseInv(afterEvent)).toBe(true);
        expect(liveCase(afterEvent)).toBe(true);
        expect(canMarkCaseHeld(afterEvent)).toBe(true);
        const heldCase = markCaseHeld(afterEvent);
        expect(safetyCaseInv(heldCase)).toBe(true);

        expect(levelForScore(0, false)).toBe("Ok");
        expect(levelForScore(watchScore, false)).toBe("Watch");
        expect(levelForScore(holdScore, false)).toBe("Hold");
        expect(levelForScore(0, true)).toBe("Hold");
        expect(contactExtractionRisk(true)).toBe(watchScore);
        expect(contactExtractionRisk(false)).toBeLessThan(watchScore);
        expect(orElseIsThreat(true, false)).toBe(true);
        expect(orElseIsThreat(false, false)).toBe(false);
        expect(orElseIsThreat(false, true)).toBe(true);

        expect(maxActiveTagsPerMember).toBeGreaterThan(0);
        expect(tagScopeFor(true)).toBe("AgentPrivateTag");
        expect(tagScopeFor(false)).toBe("MatchableTag");
        expect(isProtectedCulturalFacet("FacetNationality")).toBe(true);
        expect(isAdultOnlyFacet("FacetDatingPreference")).toBe(true);
        expect(isWorkContext("TagHire")).toBe(true);

        const guard = new LeakGuard({ canaries: ["canary_alpha_9912"] });
        const leaked = guard.check("Reach me at canary_alpha_9912 right now");
        expect(leaked.length).toBeGreaterThan(0);
        const clean = guard.check("Would you like to grab coffee in SoHo on Thursday?");
        expect(clean).toEqual([]);
      },
    });
    await flow.run(undefined);
  });
});
