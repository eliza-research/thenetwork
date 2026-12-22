// GENERATED from spec/textEnrollment.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";
import { type AgeSide as friendIntroAge_AgeSide, teenFriendMinAge as friendIntroAge_teenFriendMinAge, teenFriendMaxAge as friendIntroAge_teenFriendMaxAge, teenPartnerAge as friendIntroAge_teenPartnerAge, teenBirthGap as friendIntroAge_teenBirthGap, birthKeysWithinTwoYears as friendIntroAge_birthKeysWithinTwoYears, teenAgeCheckClear as friendIntroAge_teenAgeCheckClear, teenReady as friendIntroAge_teenReady, teenBarOnConflict as friendIntroAge_teenBarOnConflict, lawTeenReadyNeedsExactBirthDate as friendIntroAge_lawTeenReadyNeedsExactBirthDate, lawCleanRecordNeedsAgePass as friendIntroAge_lawCleanRecordNeedsAgePass, lawAnyDoubtMakesUnready as friendIntroAge_lawAnyDoubtMakesUnready, friendshipVerifyPasses as friendIntroAge_friendshipVerifyPasses, lawTeenRosterChecksReadiness as friendIntroAge_lawTeenRosterChecksReadiness, lawAdultRosterNeedsStaffVerify as friendIntroAge_lawAdultRosterNeedsStaffVerify, lawFailedAgeCheckBlocksEvenStaleReadiness as friendIntroAge_lawFailedAgeCheckBlocksEvenStaleReadiness, teenPairAllowed as friendIntroAge_teenPairAllowed, pairAgeAllowed as friendIntroAge_pairAgeAllowed, sidesAllowed as friendIntroAge_sidesAllowed, lawAdultPairUnchanged as friendIntroAge_lawAdultPairUnchanged, lawStoppedIsTheAdultRule as friendIntroAge_lawStoppedIsTheAdultRule, lawMinorPairOnlyInFriendshipLanes as friendIntroAge_lawMinorPairOnlyInFriendshipLanes, lawMinorPartnerIsThirteenToEighteen as friendIntroAge_lawMinorPartnerIsThirteenToEighteen, lawNineteenNeverWithAMinor as friendIntroAge_lawNineteenNeverWithAMinor, lawMinorPairWithinTwoYears as friendIntroAge_lawMinorPairWithinTwoYears, lawMinorPairNeedsReadySides as friendIntroAge_lawMinorPairNeedsReadySides, lawPairAgeSymmetric as friendIntroAge_lawPairAgeSymmetric, lawTeenPairWitness as friendIntroAge_lawTeenPairWitness, lawNineteenEdgeRefused as friendIntroAge_lawNineteenEdgeRefused, sideAllowedWithAll as friendIntroAge_sideAllowedWithAll, groupAgeAllowed as friendIntroAge_groupAgeAllowed, rosterHasMinor as friendIntroAge_rosterHasMinor, viaAllowedForRoster as friendIntroAge_viaAllowedForRoster, lawGroupWithMinorHoldsOnlyTeenAges as friendIntroAge_lawGroupWithMinorHoldsOnlyTeenAges, lawGroupStoppedAdultsOnly as friendIntroAge_lawGroupStoppedAdultsOnly, lawViaNeverWithAMinor as friendIntroAge_lawViaNeverWithAMinor, teenSideFits as friendIntroAge_teenSideFits, lawGroupNineteenNeverWithAMinor as friendIntroAge_lawGroupNineteenNeverWithAMinor, lawGroupMinorWithinTwoYearsOfEveryone as friendIntroAge_lawGroupMinorWithinTwoYearsOfEveryone, lawGroupWithMinorEverySideFits as friendIntroAge_lawGroupWithMinorEverySideFits, teenFriendRole as friendIntroAge_teenFriendRole, teenFriendFormat as friendIntroAge_teenFriendFormat, teenIntroShape as friendIntroAge_teenIntroShape, lawTeenShapeNeedsFriendshipLane as friendIntroAge_lawTeenShapeNeedsFriendshipLane, lawTeenShapeNeverAnEvent as friendIntroAge_lawTeenShapeNeverAnEvent, lawTeenShapeNeverVia as friendIntroAge_lawTeenShapeNeverVia, lawContributorRolesAreNotTeenRoles as friendIntroAge_lawContributorRolesAreNotTeenRoles, teenRosterMaximum as friendIntroAge_teenRosterMaximum, teenRosterSizeAllowed as friendIntroAge_teenRosterSizeAllowed, lawTeenRosterIsSmall as friendIntroAge_lawTeenRosterIsSmall, lawAdultRosterSizeUnchanged as friendIntroAge_lawAdultRosterSizeUnchanged, teenPlaceAllowed as friendIntroAge_teenPlaceAllowed, allAgesMarkValid as friendIntroAge_allAgesMarkValid, teenActivityOffered as friendIntroAge_teenActivityOffered, lawTeenPlaceIsAllAges as friendIntroAge_lawTeenPlaceIsAllAges, lawAdultPlaceUnchanged as friendIntroAge_lawAdultPlaceUnchanged, lawAllAgesNeverABarOrHome as friendIntroAge_lawAllAgesNeverABarOrHome, lawAllAgesOpensAtThirteen as friendIntroAge_lawAllAgesOpensAtThirteen, lawAdultPlansKeepTheirCatalog as friendIntroAge_lawAdultPlansKeepTheirCatalog, lawTeenGroupsGetOnlyAllAges as friendIntroAge_lawTeenGroupsGetOnlyAllAges, teenPairReservationBlocks as friendIntroAge_teenPairReservationBlocks, lawUnknownTeenPairOriginBlocks as friendIntroAge_lawUnknownTeenPairOriginBlocks, lawKnownTeenPairOriginContinues as friendIntroAge_lawKnownTeenPairOriginContinues, lawOnlyExactTeenPairOriginContinues as friendIntroAge_lawOnlyExactTeenPairOriginContinues, relayKindAllowed as friendIntroAge_relayKindAllowed, lawNoNumberOrPhotoWithAMinor as friendIntroAge_lawNoNumberOrPhotoWithAMinor, lawAdultRelayUnchanged as friendIntroAge_lawAdultRelayUnchanged, teenTextRelayTurnOpens as friendIntroAge_teenTextRelayTurnOpens, lawTeenRelayTurnNeedsCurrentReview as friendIntroAge_lawTeenRelayTurnNeedsCurrentReview, lawTeenRelayTurnNeedsSignedText as friendIntroAge_lawTeenRelayTurnNeedsSignedText, teenFriendCandidate as friendIntroAge_teenFriendCandidate, singlePlayerMember as friendIntroAge_singlePlayerMember, lawStoppedMinorIsSinglePlayer as friendIntroAge_lawStoppedMinorIsSinglePlayer, lawUnreadyMinorIsSinglePlayer as friendIntroAge_lawUnreadyMinorIsSinglePlayer, lawAdultIsNeverSinglePlayerByAge as friendIntroAge_lawAdultIsNeverSinglePlayerByAge, minorSignalOpens as friendIntroAge_minorSignalOpens, lawAdultRecordOpensOnEvidence as friendIntroAge_lawAdultRecordOpensOnEvidence, lawAgreeingMinorStatementOpensNothing as friendIntroAge_lawAgreeingMinorStatementOpensNothing } from "./friendIntroAge.ts";
import { type MatchLane as matchLane_MatchLane, type LaneShape as matchLane_LaneShape, type LaneSide as matchLane_LaneSide, type LaneLimits as matchLane_LaneLimits, type LaneWeights as matchLane_LaneWeights, laneShape as matchLane_laneShape, laneSidesCompatible as matchLane_laneSidesCompatible, lawLaneSidesSymmetric as matchLane_lawLaneSidesSymmetric, standingCeiling as matchLane_standingCeiling, standingUncertaintyCeiling as matchLane_standingUncertaintyCeiling, laneLimits as matchLane_laneLimits, lawLaneLimitsWellFormed as matchLane_lawLaneLimitsWellFormed, laneWeights as matchLane_laneWeights, lawLaneWeightsWellFormed as matchLane_lawLaneWeightsWellFormed, laneOffset as matchLane_laneOffset, lawLaneOffsetAntisymmetric as matchLane_lawLaneOffsetAntisymmetric, lanePairValue as matchLane_lanePairValue, lawLanePairValueSymmetric as matchLane_lawLanePairValueSymmetric, laneOffered as matchLane_laneOffered, lawEveryAppHasALane as matchLane_lawEveryAppHasALane, teenFriendApp as matchLane_teenFriendApp, teenFriendLane as matchLane_teenFriendLane, teenFriendCategory as matchLane_teenFriendCategory, teenGroupPlanApp as matchLane_teenGroupPlanApp, lawTeenLanesOnlyInFriendApps as matchLane_lawTeenLanesOnlyInFriendApps, lawNoTeenOnLoveOrCareer as matchLane_lawNoTeenOnLoveOrCareer, lawTeenFriendLaneSameOnBothApps as matchLane_lawTeenFriendLaneSameOnBothApps, lawNtwrkTeenCategoryIsSocial as matchLane_lawNtwrkTeenCategoryIsSocial, lawTeenFriendLaneIsOffered as matchLane_lawTeenFriendLaneIsOffered, lawTeenPlansOnlyOnFriendship as matchLane_lawTeenPlansOnlyOnFriendship, lawNoTeenDateOrWork as matchLane_lawNoTeenDateOrWork, lawNoTeenExchange as matchLane_lawNoTeenExchange, teenGenerator as matchLane_teenGenerator, lawTeenGeneratorOnlyInFriendApps as matchLane_lawTeenGeneratorOnlyInFriendApps, lawNtwrkHasNoTeenPlans as matchLane_lawNtwrkHasNoTeenPlans, lawRepeatsAndContributorsNeverTeen as matchLane_lawRepeatsAndContributorsNeverTeen } from "./matchLane.ts";
import { type UtilityTerm as pairValue_UtilityTerm, type PairSide as pairValue_PairSide, type PairRules as pairValue_PairRules } from "./pairValue.ts";

/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) */
export type RoutePhase = "AwaitingExplicitRoute" | "AwaitingFallbackRoute" | "DedicatedRoute" | "ProfileRoute" | "SurveyRoute" | "LookingForRoute" | "KeywordRoute" | "SafetyRoute" | "PendingJoinRoute" | "OpenItemRoute" | "RecentAppRoute" | "DefaultNetworkRoute";
/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) */
export interface TextRoute { phase: RoutePhase }
/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) */
export interface ExplicitFacts { dedicated: boolean; profileApp: boolean; surveyApp: boolean; pendingEnrollmentAnswer: boolean; appKeyword: boolean }
/** Story: Text the Network to join an app / A pending join routes only a possible join answer (spec/textEnrollment.md) */
export interface FallbackFacts { safetyClaim: boolean; hasPendingJoin: boolean; alreadyInPendingApp: boolean; hasMembership: boolean; answerHasAge: boolean; answerCompletesPendingJoin: boolean; hasOpenItem: boolean }
/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) */
export type JoinPhase = "AwaitingBan" | "JoinHeld" | "AwaitingInvite" | "InviteRequired" | "AwaitingAnswer" | "AskForAge" | "AskForHome" | "AwaitingJoinAge" | "RefuseAge" | "AskForName" | "AwaitingMember" | "AwaitingWelcome" | "JoinedWaitlist" | "JoinedWithShare" | "JoinedWithLookingFor" | "JoinedWithoutFollowUp" | "AwaitingAgeRecord" | "AwaitingInviteAgeRecord";
/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) */
export interface TextJoin { phase: JoinPhase; ageAllowed: boolean; hasName: boolean; invalidHome: boolean; hasAge: boolean; ageRecorded: boolean; floorRefused: boolean }
/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) */
export interface JoinAnswerFacts { hasAge: boolean; hasName: boolean; invalidHome: boolean; floorRefused: boolean }
/** Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed (spec/textEnrollment.md) */
export type JoinMembership = "NoMembership" | "InvitedMembership" | "LiveMembership" | "RemovedMembership";
/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) */
export type OtherAppOutcome = "SkipOtherApp" | "KeepOtherApp" | "CreateOtherApp";
/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) */
export type MinorNotice = "MinorSinglePlayerNotice" | "MinorBirthdayNotice" | "MinorAgeCheckNotice" | "MinorTeenFriendNotice" | "MinorLoveNotice" | "MinorCareerNotice";
/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) */
export type JoinAnswerSettledJoinPhase = Extract<JoinPhase, "AskForAge" | "AskForHome" | "AwaitingJoinAge" | "RefuseAge" | "AskForName" | "AwaitingMember" | "AwaitingWelcome" | "JoinedWaitlist" | "JoinedWithShare" | "JoinedWithLookingFor" | "JoinedWithoutFollowUp">;
/** Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed (spec/textEnrollment.md) */
export type TextJoinKeepsMemberIdJoinMembership = Extract<JoinMembership, "InvitedMembership" | "LiveMembership">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkJoinBan"; banned: boolean }
  | { type: "checkInvitation"; inviteOnly: boolean; invited: boolean; sharedNetwork: boolean; hasAge: boolean }
  | { type: "readJoinAnswer"; answerFacts: JoinAnswerFacts }
  | { type: "recordStatedAge" }
  | { type: "checkTextJoinAge"; ageAllowed: boolean }
  | { type: "recordTextMembership"; membershipActive: boolean }
  | { type: "recordWelcome"; hasOtherApp: boolean; sharedNetwork: boolean; invited: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/textEnrollment.md","transitions":{"checkJoinBan":"Story: Text the Network to join an app / A join needs permission to enter this app","checkInvitation":"Story: Text the Network to join an app / A join needs permission to enter this app","readJoinAnswer":"Story: Text the Network to join an app / Confirm age before creating a member","recordStatedAge":"Story: Text the Network to join an app / Confirm age before creating a member","checkTextJoinAge":"Story: Text the Network to join an app / Confirm age before creating a member","recordTextMembership":"Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up","recordWelcome":"Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up"},"guards":{"checkJoinBan":"Story: Text the Network to join an app / A join needs permission to enter this app","checkInvitation":"Story: Text the Network to join an app / A join needs permission to enter this app","readJoinAnswer":"Story: Text the Network to join an app / Confirm age before creating a member","recordStatedAge":"Story: Text the Network to join an app / Confirm age before creating a member","checkTextJoinAge":"Story: Text the Network to join an app / Confirm age before creating a member","recordTextMembership":"Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up","recordWelcome":"Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up"},"schemas":{"RoutePhase":"Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority","TextRoute":"Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority","ExplicitFacts":"Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority","FallbackFacts":"Story: Text the Network to join an app / A pending join routes only a possible join answer","JoinPhase":"Story: Text the Network to join an app / A join needs permission to enter this app","TextJoin":"Story: Text the Network to join an app / A join needs permission to enter this app","JoinAnswerFacts":"Story: Text the Network to join an app / Confirm age before creating a member","JoinMembership":"Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed","OtherAppOutcome":"Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment","MinorNotice":"Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes","JoinAnswerSettledJoinPhase":"Story: Text the Network to join an app / Confirm age before creating a member","TextJoinKeepsMemberIdJoinMembership":"Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed"}};

/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) */
export const initialRoute: TextRoute = { phase: "AwaitingExplicitRoute" };
/** Story: Text the Network to join an app / A prepared Career signup names its app on a separate first line (spec/textEnrollment.md) */
export const preparedCareerTextHeader: string = "join career";
/** Story: Text the Network to join an app / A pending join routes only a possible join answer (spec/textEnrollment.md) */
export const openRouteOpportunityStates: string[] = ["PROPOSED", "SCHEDULED", "COMPLETED"];
/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) */
export const initial: TextJoin = { phase: "AwaitingBan", ageAllowed: false, hasName: false, invalidHome: false, hasAge: false, ageRecorded: false, floorRefused: false };
/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) */
export const completedAnswer: JoinAnswerFacts = { hasAge: true, hasName: true, invalidHome: false, floorRefused: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: TextJoin): boolean {
  return alwaysInviteRefusalKeepsStatedAge(current) && alwaysStatedAgeRecordedFirst(current) && alwaysRefusedFloorOnlyDeclines(current) && alwaysMembershipRequiresCompletedEligibleAnswer(current);
}

/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) @throws {never} */
//@ pure
export function checkExplicitRoute(routing: TextRoute, explicitFacts: ExplicitFacts): TextRoute {
  return routing.phase !== "AwaitingExplicitRoute" ? routing : (explicitFacts.dedicated ? ({ phase: "DedicatedRoute" } as TextRoute) : (explicitFacts.profileApp ? ({ phase: "ProfileRoute" } as TextRoute) : (explicitFacts.surveyApp ? ({ phase: "SurveyRoute" } as TextRoute) : (explicitFacts.pendingEnrollmentAnswer ? ({ phase: "LookingForRoute" } as TextRoute) : (explicitFacts.appKeyword ? ({ phase: "KeywordRoute" } as TextRoute) : ({ phase: "AwaitingFallbackRoute" } as TextRoute))))));
}

/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawDedicatedLineTakesPrecedence(profileApp: boolean, surveyApp: boolean, pendingEnrollmentAnswer: boolean, appKeyword: boolean): boolean {
  //@ ensures \result === true
  return checkExplicitRoute(initialRoute, ({ dedicated: true, profileApp: profileApp, surveyApp: surveyApp, pendingEnrollmentAnswer: pendingEnrollmentAnswer, appKeyword: appKeyword } as ExplicitFacts)).phase === "DedicatedRoute";
}

/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawProfileReadTakesPrecedence(surveyApp: boolean, pendingEnrollmentAnswer: boolean, appKeyword: boolean): boolean {
  //@ ensures \result === true
  return checkExplicitRoute(initialRoute, ({ dedicated: false, profileApp: true, surveyApp: surveyApp, pendingEnrollmentAnswer: pendingEnrollmentAnswer, appKeyword: appKeyword } as ExplicitFacts)).phase === "ProfileRoute";
}

/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawSurveyReplyTakesPrecedence(pendingEnrollmentAnswer: boolean, appKeyword: boolean): boolean {
  //@ ensures \result === true
  return checkExplicitRoute(initialRoute, ({ dedicated: false, profileApp: false, surveyApp: true, pendingEnrollmentAnswer: pendingEnrollmentAnswer, appKeyword: appKeyword } as ExplicitFacts)).phase === "SurveyRoute";
}

/** Story: Text the Network to join an app / Dedicated lines and explicit app choices take priority (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawPendingEnrollmentAnswerTakesPrecedence(appKeyword: boolean): boolean {
  //@ ensures \result === true
  return checkExplicitRoute(initialRoute, ({ dedicated: false, profileApp: false, surveyApp: false, pendingEnrollmentAnswer: true, appKeyword: appKeyword } as ExplicitFacts)).phase === "LookingForRoute";
}

/** Story: Text the Network to join an app / A prepared Career signup names its app on a separate first line (spec/textEnrollment.md) @throws {never} */
//@ pure
export function preparedCareerTextNamesApp(header: string, profilePresent: boolean): boolean {
  return header === preparedCareerTextHeader && profilePresent;
}

/** Story: Text the Network to join an app / A prepared Career signup names its app on a separate first line (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawPreparedCareerTextRequiresExplicitHeader(header: string, profilePresent: boolean): boolean {
  //@ ensures \result === true
  return preparedCareerTextNamesApp(header, profilePresent) === (header === preparedCareerTextHeader && profilePresent);
}

/** Story: Text the Network to join an app / A pending join routes only a possible join answer (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawClosedOpportunityCannotSupplyRoute(opportunityState: string): boolean {
  //@ ensures \result === true
  return !(opportunityState === "CANCELLED" || opportunityState === "SKIPPED") || !openRouteOpportunityStates.includes(opportunityState);
}

/** Story: Text the Network to join an app / A pending join routes only a possible join answer (spec/textEnrollment.md) @throws {never} */
//@ pure
export function shouldReadPendingAnswer(hasPendingJoin: boolean, alreadyInPendingApp: boolean, hasMembership: boolean): boolean {
  return hasPendingJoin && !alreadyInPendingApp && hasMembership;
}

/** Story: Text the Network to join an app / A pending join routes only a possible join answer (spec/textEnrollment.md) @throws {never} */
//@ pure
export function checkFallbackRoute(routing: TextRoute, fallbackFacts: FallbackFacts): TextRoute {
  return routing.phase !== "AwaitingFallbackRoute" ? routing : (fallbackFacts.safetyClaim ? ({ phase: "SafetyRoute" } as TextRoute) : (fallbackFacts.hasPendingJoin && !fallbackFacts.alreadyInPendingApp && (!fallbackFacts.hasMembership || fallbackFacts.answerHasAge || fallbackFacts.answerCompletesPendingJoin) ? ({ phase: "PendingJoinRoute" } as TextRoute) : (fallbackFacts.hasOpenItem ? ({ phase: "OpenItemRoute" } as TextRoute) : (fallbackFacts.hasMembership ? ({ phase: "RecentAppRoute" } as TextRoute) : ({ phase: "DefaultNetworkRoute" } as TextRoute)))));
}

/** Story: Text the Network to join an app / A pending join routes only a possible join answer (spec/textEnrollment.md) @throws {never} */
//@ pure
export function pendingMatchesApp(pendingApp: string, routedApp: string): boolean {
  return pendingApp === routedApp;
}

/** Story: Text the Network to join an app / A safety claim routes before every other fallback (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawSafetyClaimRoutesFirst(hasPendingJoin: boolean, alreadyInPendingApp: boolean, hasMembership: boolean, answerHasAge: boolean, answerCompletesPendingJoin: boolean, hasOpenItem: boolean): boolean {
  //@ ensures \result === true
  return checkFallbackRoute(({ phase: "AwaitingFallbackRoute" } as TextRoute), ({ safetyClaim: true, hasPendingJoin: hasPendingJoin, alreadyInPendingApp: alreadyInPendingApp, hasMembership: hasMembership, answerHasAge: answerHasAge, answerCompletesPendingJoin: answerCompletesPendingJoin, hasOpenItem: hasOpenItem } as FallbackFacts)).phase === "SafetyRoute";
}

/** Story: Text the Network to join an app / A safety claim routes before every other fallback (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawExplicitRouteKeepsSafetyClaimOut(dedicated: boolean, profileApp: boolean, surveyApp: boolean, pendingEnrollmentAnswer: boolean, appKeyword: boolean): boolean {
  //@ ensures \result === true
  return !(dedicated || profileApp || surveyApp || pendingEnrollmentAnswer || appKeyword) || checkFallbackRoute(checkExplicitRoute(initialRoute, ({ dedicated: dedicated, profileApp: profileApp, surveyApp: surveyApp, pendingEnrollmentAnswer: pendingEnrollmentAnswer, appKeyword: appKeyword } as ExplicitFacts)), ({ safetyClaim: true, hasPendingJoin: false, alreadyInPendingApp: false, hasMembership: true, answerHasAge: false, answerCompletesPendingJoin: false, hasOpenItem: false } as FallbackFacts)).phase !== "SafetyRoute";
}

/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) @throws {never} */
//@ pure
export function canCheckJoinBan(joining: TextJoin): boolean {
  return joining.phase === "AwaitingBan";
}

/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) @throws {never} */
//@ pure
export function checkJoinBan(joining: TextJoin, banned: boolean): TextJoin {
  //@ ensures (inv(joining) && canCheckJoinBan(joining)) ==> alwaysInviteRefusalKeepsStatedAge(\result)
  //@ ensures (inv(joining) && canCheckJoinBan(joining)) ==> alwaysStatedAgeRecordedFirst(\result)
  //@ ensures (inv(joining) && canCheckJoinBan(joining)) ==> alwaysRefusedFloorOnlyDeclines(\result)
  //@ ensures (inv(joining) && canCheckJoinBan(joining)) ==> alwaysMembershipRequiresCompletedEligibleAnswer(\result)
  return { ...joining, phase: banned ? "JoinHeld" : "AwaitingInvite" };
}

/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) @throws {never} */
//@ pure
export function canCheckInvitation(joining: TextJoin): boolean {
  return joining.phase === "AwaitingInvite";
}

/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) @throws {never} */
//@ pure
export function checkInvitation(joining: TextJoin, inviteOnly: boolean, invited: boolean, sharedNetwork: boolean, hasAge: boolean): TextJoin {
  //@ ensures (inv(joining) && canCheckInvitation(joining)) ==> alwaysInviteRefusalKeepsStatedAge(\result)
  //@ ensures (inv(joining) && canCheckInvitation(joining)) ==> alwaysStatedAgeRecordedFirst(\result)
  //@ ensures (inv(joining) && canCheckInvitation(joining)) ==> alwaysRefusedFloorOnlyDeclines(\result)
  //@ ensures (inv(joining) && canCheckInvitation(joining)) ==> alwaysMembershipRequiresCompletedEligibleAnswer(\result)
  return inviteOnly && !invited && !sharedNetwork ? ({ ...joining, hasAge: hasAge, phase: hasAge ? "AwaitingInviteAgeRecord" : "InviteRequired" } as TextJoin) : ({ ...joining, phase: "AwaitingAnswer" } as TextJoin);
}

/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) @throws {never} */
//@ pure
export function alwaysInviteRefusalKeepsStatedAge(joining: TextJoin): boolean {
  return !(joining.phase === "InviteRequired" && joining.hasAge) || joining.ageRecorded;
}

/** Story: Text the Network to join an app / A join needs permission to enter this app (spec/textEnrollment.md) @throws {never} */
//@ pure
export function sometimesInviteRefusalRecordsAge(joining: TextJoin): boolean {
  return joining.phase === "InviteRequired" && joining.ageRecorded;
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function canReadJoinAnswer(joining: TextJoin): boolean {
  return joining.phase === "AwaitingAnswer";
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function readJoinAnswer(joining: TextJoin, answerFacts: JoinAnswerFacts): TextJoin {
  //@ ensures (inv(joining) && canReadJoinAnswer(joining)) ==> alwaysInviteRefusalKeepsStatedAge(\result)
  //@ ensures (inv(joining) && canReadJoinAnswer(joining)) ==> alwaysStatedAgeRecordedFirst(\result)
  //@ ensures (inv(joining) && canReadJoinAnswer(joining)) ==> alwaysRefusedFloorOnlyDeclines(\result)
  //@ ensures (inv(joining) && canReadJoinAnswer(joining)) ==> alwaysMembershipRequiresCompletedEligibleAnswer(\result)
  return { ...joining, hasName: answerFacts.hasName, invalidHome: answerFacts.invalidHome, hasAge: answerFacts.hasAge, floorRefused: answerFacts.floorRefused, phase: answerFacts.hasAge ? "AwaitingAgeRecord" : (answerFacts.floorRefused ? "RefuseAge" : (answerFacts.invalidHome ? "AskForHome" : "AskForAge")) };
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function canRecordStatedAge(joining: TextJoin): boolean {
  return joining.phase === "AwaitingAgeRecord" || joining.phase === "AwaitingInviteAgeRecord";
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function recordStatedAge(joining: TextJoin): TextJoin {
  //@ ensures (inv(joining) && canRecordStatedAge(joining)) ==> alwaysInviteRefusalKeepsStatedAge(\result)
  //@ ensures (inv(joining) && canRecordStatedAge(joining)) ==> alwaysStatedAgeRecordedFirst(\result)
  //@ ensures (inv(joining) && canRecordStatedAge(joining)) ==> alwaysRefusedFloorOnlyDeclines(\result)
  //@ ensures (inv(joining) && canRecordStatedAge(joining)) ==> alwaysMembershipRequiresCompletedEligibleAnswer(\result)
  return { ...joining, ageRecorded: true, phase: joining.phase === "AwaitingInviteAgeRecord" ? "InviteRequired" : "AwaitingJoinAge" };
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function canCheckTextJoinAge(joining: TextJoin): boolean {
  return joining.phase === "AwaitingJoinAge";
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function checkTextJoinAge(joining: TextJoin, ageAllowed: boolean): TextJoin {
  //@ ensures (inv(joining) && canCheckTextJoinAge(joining)) ==> alwaysInviteRefusalKeepsStatedAge(\result)
  //@ ensures (inv(joining) && canCheckTextJoinAge(joining)) ==> alwaysStatedAgeRecordedFirst(\result)
  //@ ensures (inv(joining) && canCheckTextJoinAge(joining)) ==> alwaysRefusedFloorOnlyDeclines(\result)
  //@ ensures (inv(joining) && canCheckTextJoinAge(joining)) ==> alwaysMembershipRequiresCompletedEligibleAnswer(\result)
  return { ...joining, ageAllowed: ageAllowed, phase: !ageAllowed || joining.floorRefused ? "RefuseAge" : (joining.invalidHome ? "AskForHome" : (joining.hasName ? "AwaitingMember" : "AskForName")) };
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function joinAnswerSettled(phase: JoinPhase): boolean {
  return phase === "AwaitingJoinAge" || phase === "RefuseAge" || phase === "AskForAge" || phase === "AskForHome" || phase === "AskForName" || phase === "AwaitingMember" || phase === "AwaitingWelcome" || phase === "JoinedWaitlist" || phase === "JoinedWithShare" || phase === "JoinedWithLookingFor" || phase === "JoinedWithoutFollowUp";
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function alwaysStatedAgeRecordedFirst(joining: TextJoin): boolean {
  return !(joining.hasAge && joinAnswerSettled(joining.phase)) || joining.ageRecorded;
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function alwaysRefusedFloorOnlyDeclines(joining: TextJoin): boolean {
  return !(joining.floorRefused && joinAnswerSettled(joining.phase)) || (joining.phase === "RefuseAge" || joining.phase === "AwaitingJoinAge");
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function sometimesRecordsStatedAge(joining: TextJoin): boolean {
  return joining.phase === "AwaitingAgeRecord";
}

/** Story: Text the Network to join an app / Confirm age before creating a member (spec/textEnrollment.md) @throws {never} */
//@ pure
export function sometimesDeclinesRecordedFloor(joining: TextJoin): boolean {
  return joining.phase === "RefuseAge" && joining.floorRefused && !joining.hasAge;
}

/** Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed (spec/textEnrollment.md) @throws {never} */
//@ pure
export function textJoinKeepsMemberId(membership: JoinMembership): boolean {
  return membership === "InvitedMembership" || membership === "LiveMembership";
}

/** Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawNoMembershipGetsNewMemberId(membership: JoinMembership): boolean {
  //@ ensures \result === true
  return !(membership === "NoMembership") || !textJoinKeepsMemberId(membership);
}

/** Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawRemovedMembershipGetsNewMemberId(membership: JoinMembership): boolean {
  //@ ensures \result === true
  return !(membership === "RemovedMembership") || !textJoinKeepsMemberId(membership);
}

/** Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawLiveMembershipKeepsItsMemberId(membership: JoinMembership): boolean {
  //@ ensures \result === true
  return !(membership === "LiveMembership") || textJoinKeepsMemberId(membership);
}

/** Story: Text the Network to join an app / A text join keeps the member id of a membership that is not removed (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawInvitedMembershipKeepsItsMemberId(membership: JoinMembership): boolean {
  //@ ensures \result === true
  return !(membership === "InvitedMembership") || textJoinKeepsMemberId(membership);
}

/** Story: Text the Network to join an app / A recorded-age decline without a stated age is sent at most once a day (spec/textEnrollment.md) @throws {never} */
//@ pure
export function sendAgeDecline(statedAge: boolean, declinedInLastDay: boolean): boolean {
  return statedAge || !declinedInLastDay;
}

/** Story: Text the Network to join an app / A recorded-age decline without a stated age is sent at most once a day (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawStatedAgeDeclineIsAlwaysSent(declinedInLastDay: boolean): boolean {
  //@ ensures \result === true
  return sendAgeDecline(true, declinedInLastDay);
}

/** Story: Text the Network to join an app / A recorded-age decline without a stated age is sent at most once a day (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawRecordedAgeDeclineAtMostOnceADay(statedAge: boolean): boolean {
  //@ ensures \result === true
  return !(!statedAge) || !sendAgeDecline(statedAge, true);
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function canRecordTextMembership(joining: TextJoin): boolean {
  return joining.phase === "AwaitingMember" && joining.ageAllowed && joining.hasName && !joining.invalidHome;
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function recordTextMembership(joining: TextJoin, membershipActive: boolean): TextJoin {
  //@ ensures (inv(joining) && canRecordTextMembership(joining)) ==> alwaysInviteRefusalKeepsStatedAge(\result)
  //@ ensures (inv(joining) && canRecordTextMembership(joining)) ==> alwaysStatedAgeRecordedFirst(\result)
  //@ ensures (inv(joining) && canRecordTextMembership(joining)) ==> alwaysRefusedFloorOnlyDeclines(\result)
  //@ ensures (inv(joining) && canRecordTextMembership(joining)) ==> alwaysMembershipRequiresCompletedEligibleAnswer(\result)
  return { ...joining, phase: membershipActive ? "AwaitingWelcome" : "JoinedWaitlist" };
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function canRecordWelcome(joining: TextJoin): boolean {
  return joining.phase === "AwaitingWelcome" && joining.ageAllowed && joining.hasName && !joining.invalidHome;
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function recordWelcome(joining: TextJoin, hasOtherApp: boolean, sharedNetwork: boolean, invited: boolean): TextJoin {
  //@ ensures (inv(joining) && canRecordWelcome(joining)) ==> alwaysInviteRefusalKeepsStatedAge(\result)
  //@ ensures (inv(joining) && canRecordWelcome(joining)) ==> alwaysStatedAgeRecordedFirst(\result)
  //@ ensures (inv(joining) && canRecordWelcome(joining)) ==> alwaysRefusedFloorOnlyDeclines(\result)
  //@ ensures (inv(joining) && canRecordWelcome(joining)) ==> alwaysMembershipRequiresCompletedEligibleAnswer(\result)
  return { ...joining, phase: hasOtherApp ? "JoinedWithShare" : (sharedNetwork && !invited ? "JoinedWithLookingFor" : "JoinedWithoutFollowUp") };
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function alwaysMembershipRequiresCompletedEligibleAnswer(joining: TextJoin): boolean {
  return !(joining.phase === "AwaitingMember" || joining.phase === "AwaitingWelcome" || joining.phase === "JoinedWaitlist" || joining.phase === "JoinedWithShare" || joining.phase === "JoinedWithLookingFor" || joining.phase === "JoinedWithoutFollowUp") || (joining.ageAllowed && joining.hasName && !joining.invalidHome);
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function sometimesAsksAge(joining: TextJoin): boolean {
  return joining.phase === "AskForAge";
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function sometimesRefusesAge(joining: TextJoin): boolean {
  return joining.phase === "RefuseAge";
}

/** Story: Text the Network to join an app / An active membership gets its welcome and at most one follow-up (spec/textEnrollment.md) @throws {never} */
//@ pure
export function sometimesAsksWhatTheyWant(joining: TextJoin): boolean {
  return joining.phase === "JoinedWithLookingFor";
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function shouldReadLookingFor(hasKeyword: boolean, profileRead: boolean, isNetwork: boolean): boolean {
  return !(hasKeyword || profileRead) && isNetwork;
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function answersServiceOffer(threaded: boolean, currentOffer: boolean, otherQuestion: boolean): boolean {
  return threaded ? currentOffer : !otherQuestion;
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawOldThreadCannotSelectAService(otherQuestion: boolean): boolean {
  //@ ensures \result === true
  return !answersServiceOffer(true, false, otherQuestion);
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawUnthreadedAnswerStaysWithOpenQuestion(currentOffer: boolean): boolean {
  //@ ensures \result === true
  return !answersServiceOffer(false, currentOffer, true);
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawAnAnswerToThisOfferIsScoped(otherQuestion: boolean): boolean {
  //@ ensures \result === true
  return answersServiceOffer(true, true, otherQuestion);
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function namedOtherApp(appName: string, running: boolean): boolean {
  return appName !== "ntwrk" && running;
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function networkEnrollmentAllowed(hasPerson: boolean, hasNetworkMembership: boolean, banned: boolean): boolean {
  return hasPerson && hasNetworkMembership && !banned;
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function otherAppAllowed(appName: string, adult: boolean): boolean {
  return adult || (appName !== "love" && appName !== "career");
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function otherAppEnrollment(existingMember: boolean, ageEligible: boolean): OtherAppOutcome {
  return existingMember ? "KeepOtherApp" : (ageEligible ? "CreateOtherApp" : "SkipOtherApp");
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function bindTextJoinMember(sameRoutedApp: boolean, samePerson: boolean): boolean {
  return sameRoutedApp && samePerson;
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawAnotherAppCannotRebindTextJoin(samePerson: boolean): boolean {
  //@ ensures \result === true
  return !bindTextJoinMember(false, samePerson);
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawLoveEnrollmentRequiresAdult(adult: boolean): boolean {
  //@ ensures \result === true
  return !otherAppAllowed("love", adult) || adult;
}

/** Story: Choose other apps from The Network / A current Network member's answer controls other-app enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawMinorEnrollsOnlyInFriendApps(appName: string): boolean {
  //@ ensures \result === true
  return !otherAppAllowed(appName, false) || (appName !== "love" && appName !== "career");
}

/** Story: Choose other apps from The Network / A first-contact notice cannot substitute for enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function firstContactMayCheckAge(signedTurn: boolean, nonMember: boolean, banned: boolean): boolean {
  return signedTurn && nonMember && !banned;
}

/** Story: Choose other apps from The Network / A first-contact notice cannot substitute for enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function firstContactNoticeAllowed(signedTurn: boolean, nonMember: boolean, banned: boolean, joinAgeAllowed: boolean, ageFloorAllowed: boolean): boolean {
  return firstContactMayCheckAge(signedTurn, nonMember, banned) && joinAgeAllowed && ageFloorAllowed;
}

/** Story: Choose other apps from The Network / A first-contact notice cannot substitute for enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawFirstContactNoticeRequiresEligibleNumber(signedTurn: boolean, nonMember: boolean, banned: boolean, joinAgeAllowed: boolean, ageFloorAllowed: boolean): boolean {
  //@ ensures \result === true
  return !firstContactNoticeAllowed(signedTurn, nonMember, banned, joinAgeAllowed, ageFloorAllowed) || (signedTurn && nonMember && !banned && joinAgeAllowed && ageFloorAllowed);
}

/** Story: Choose other apps from The Network / A first-contact notice cannot substitute for enrollment (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawMemberOrBannedGetsNoNotice(signedTurn: boolean, nonMember: boolean, banned: boolean, joinAgeAllowed: boolean, ageFloorAllowed: boolean): boolean {
  //@ ensures \result === true
  return !(!nonMember || banned || !signedTurn) || !firstContactNoticeAllowed(signedTurn, nonMember, banned, joinAgeAllowed, ageFloorAllowed);
}

/** Story: Tell a teen what the text line does with their age / A birthday is kept only for a person who can join (spec/textEnrollment.md) @throws {never} */
//@ pure
export function birthdayRecorded(birthKey: number, minDay: number): boolean {
  return memberAge_joinableAge(memberAge_ageOnDay(birthKey, minDay));
}

/** Story: Tell a teen what the text line does with their age / A birthday is kept only for a person who can join (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawUnderThirteenBirthdayIsNotRecorded(birthKey: number, minDay: number): boolean {
  //@ ensures \result === true
  return !(memberAge_ageOnDay(birthKey, minDay) < memberAge_minMemberAge) || !birthdayRecorded(birthKey, minDay);
}

/** Story: Tell a teen what the text line does with their age / A birthday is kept only for a person who can join (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawThirteenBirthdayIsRecorded(minDay: number): boolean {
  //@ ensures \result === true
  return birthdayRecorded(exact_textEnrollment(minDay - exact_textEnrollment(13 * memberAge_dayKeyYear)), minDay);
}

/** Story: Tell a teen what the text line does with their age / A typed age rises only on the anniversary of the day it was stated (spec/textEnrollment.md) @throws {never} */
//@ pure
export function statedAgeNow(selfAge: number, statedDay: number, minDay: number): number {
  return memberAge_ageOnDay(memberAge_statedAgeUpper(selfAge, statedDay), minDay);
}

/** Story: Tell a teen what the text line does with their age / A typed age rises only on the anniversary of the day it was stated (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawStatedAgeNeverFallsBelowTheStatement(selfAge: number, statedDay: number, minDay: number): boolean {
  //@ ensures \result === true
  return !(selfAge >= 0 && minDay >= statedDay) || statedAgeNow(selfAge, statedDay, minDay) >= selfAge;
}

/** Story: Tell a teen what the text line does with their age / A numeric birthday is read only when its month is clear (spec/textEnrollment.md) @throws {never} */
//@ pure
export function numericDateAmbiguous(firstNumber: number, secondNumber: number): boolean {
  return firstNumber >= 1 && firstNumber <= 12 && secondNumber >= 1 && secondNumber <= 12 && firstNumber !== secondNumber;
}

/** Story: Tell a teen what the text line does with their age / A numeric birthday is read only when its month is clear (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawSameNumbersAreClear(firstNumber: number): boolean {
  //@ ensures \result === true
  return !numericDateAmbiguous(firstNumber, firstNumber);
}

/** Story: Tell a teen what the text line does with their age / A numeric birthday is read only when its month is clear (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawDayAfterTwelveIsClear(firstNumber: number, secondNumber: number): boolean {
  //@ ensures \result === true
  return !(secondNumber > 12) || !numericDateAmbiguous(firstNumber, secondNumber);
}

/** Story: Tell a teen what the text line does with their age / A numeric birthday is read only when its month is clear (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawSwappedNumbersAreAlsoAmbiguous(firstNumber: number, secondNumber: number): boolean {
  //@ ensures \result === true
  return numericDateAmbiguous(firstNumber, secondNumber) === numericDateAmbiguous(secondNumber, firstNumber);
}

/** Story: Tell a teen what the text line does with their age / A numeric birthday is read only when its month is clear (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawJanuaryTwelfthIsAmbiguous(firstNumber: number): boolean {
  //@ ensures \result === true
  return !(firstNumber === 1) || numericDateAmbiguous(firstNumber, 12);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps its birthday only when nothing else in it contradicts it (spec/textEnrollment.md) @throws {never} */
//@ pure
export function joinBirthDateKept(hasTypedAge: boolean, typedAge: number, birthAge: number, otherNumber: boolean): boolean {
  return hasTypedAge ? exact_textEnrollment(typedAge - birthAge) <= 1 && exact_textEnrollment(birthAge - typedAge) <= 1 : !otherNumber;
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps its birthday only when nothing else in it contradicts it (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawBirthdayAloneIsKept(typedAge: number, birthAge: number): boolean {
  //@ ensures \result === true
  return joinBirthDateKept(false, typedAge, birthAge, false);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps its birthday only when nothing else in it contradicts it (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawBirthdayBesideAnotherNumberIsDropped(typedAge: number, birthAge: number): boolean {
  //@ ensures \result === true
  return !joinBirthDateKept(false, typedAge, birthAge, true);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps its birthday only when nothing else in it contradicts it (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawAgreeingTypedAgeKeepsTheBirthday(typedAge: number, otherNumber: boolean): boolean {
  //@ ensures \result === true
  return joinBirthDateKept(true, typedAge, typedAge, otherNumber) && joinBirthDateKept(true, typedAge, exact_textEnrollment(typedAge + 1), otherNumber);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps its birthday only when nothing else in it contradicts it (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawFarTypedAgeDropsTheBirthday(typedAge: number, birthAge: number, otherNumber: boolean): boolean {
  //@ ensures \result === true
  return !(exact_textEnrollment(typedAge - birthAge) > 1 || exact_textEnrollment(birthAge - typedAge) > 1) || !joinBirthDateKept(true, typedAge, birthAge, otherNumber);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps a contradicted typed age only when it is under 13 (spec/textEnrollment.md) @throws {never} */
//@ pure
export function joinTypedAgeKept(hasBirthAge: boolean, typedAge: number, birthAge: number): boolean {
  return !hasBirthAge || joinBirthDateKept(true, typedAge, birthAge, true) || !memberAge_joinableAge(typedAge);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps a contradicted typed age only when it is under 13 (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawTypedAgeAloneIsKept(typedAge: number, birthAge: number): boolean {
  //@ ensures \result === true
  return joinTypedAgeKept(false, typedAge, birthAge);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps a contradicted typed age only when it is under 13 (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawTypedChildAgeIsKept(hasBirthAge: boolean, birthAge: number): boolean {
  //@ ensures \result === true
  return joinTypedAgeKept(hasBirthAge, 12, birthAge);
}

/** Story: Tell a teen what the text line does with their age / A join answer keeps a contradicted typed age only when it is under 13 (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawFarJoinableTypedAgeIsDropped(typedAge: number): boolean {
  //@ ensures \result === true
  return !memberAge_joinableAge(typedAge) || !joinTypedAgeKept(true, typedAge, exact_textEnrollment(typedAge + 2));
}

/** Story: Tell a teen what the text line does with their age / An older age from a teen with a birth date is a contradiction (spec/textEnrollment.md) @throws {never} */
//@ pure
export function teenBirthDateContradicted(birthExact: boolean, birthKey: number, minDay: number, maxDay: number, selfAge: number): boolean {
  return birthExact && friendIntroAge_teenPartnerAge(birthKey, minDay, maxDay) && (selfAge > friendIntroAge_teenFriendMaxAge || selfAge > exact_textEnrollment(memberAge_ageOnDay(birthKey, maxDay) + 1));
}

/** Story: Tell a teen what the text line does with their age / An older age from a teen with a birth date is a contradiction (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawAdultStatementContradictsATeenBirthDate(selfAge: number): boolean {
  //@ ensures \result === true
  return !(selfAge > friendIntroAge_teenFriendMaxAge) || teenBirthDateContradicted(true, 20100315, 20261122, 20261122, selfAge);
}

/** Story: Tell a teen what the text line does with their age / An older age from a teen with a birth date is a contradiction (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawTwoYearsOlderContradictsATeenBirthDate(selfAge: number): boolean {
  //@ ensures \result === true
  return !(selfAge >= 18) || teenBirthDateContradicted(true, 20100315, 20261122, 20261122, selfAge);
}

/** Story: Tell a teen what the text line does with their age / An older age from a teen with a birth date is a contradiction (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawOneYearOlderIsNoContradiction(birthExact: boolean): boolean {
  //@ ensures \result === true
  return !teenBirthDateContradicted(birthExact, 20100315, 20261122, 20261122, 17);
}

/** Story: Tell a teen what the text line does with their age / An older age from a teen with a birth date is a contradiction (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawCloseTeenStatementIsNoContradiction(birthExact: boolean, birthKey: number, minDay: number, maxDay: number, selfAge: number): boolean {
  //@ ensures \result === true
  return !(selfAge <= friendIntroAge_teenFriendMaxAge && selfAge <= exact_textEnrollment(memberAge_ageOnDay(birthKey, maxDay) + 1)) || !teenBirthDateContradicted(birthExact, birthKey, minDay, maxDay, selfAge);
}

/** Story: Tell a teen what the text line does with their age / An older age from a teen with a birth date is a contradiction (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawTypedAgeIsNoContradiction(birthKey: number, minDay: number, maxDay: number, selfAge: number): boolean {
  //@ ensures \result === true
  return !teenBirthDateContradicted(false, birthKey, minDay, maxDay, selfAge);
}

/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) @throws {never} */
//@ pure
export function minorNoticeFor(app: string, teenIntros: boolean, teenReady: boolean, birthExact: boolean, doubtStored: boolean): MinorNotice {
  return app === "love" ? "MinorLoveNotice" : (app === "career" ? "MinorCareerNotice" : (doubtStored ? "MinorSinglePlayerNotice" : (matchLane_teenFriendApp(app) && teenIntros && teenReady && birthExact ? "MinorTeenFriendNotice" : (matchLane_teenFriendApp(app) && teenIntros && !birthExact ? "MinorBirthdayNotice" : (matchLane_teenFriendApp(app) && teenIntros ? "MinorAgeCheckNotice" : "MinorSinglePlayerNotice")))));
}

/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawLoveMinorHearsNoDates(teenIntros: boolean, teenReady: boolean, birthExact: boolean, doubtStored: boolean): boolean {
  //@ ensures \result === true
  return minorNoticeFor("love", teenIntros, teenReady, birthExact, doubtStored) === "MinorLoveNotice";
}

/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawCareerMinorHearsNoWork(teenIntros: boolean, teenReady: boolean, birthExact: boolean, doubtStored: boolean): boolean {
  //@ ensures \result === true
  return minorNoticeFor("career", teenIntros, teenReady, birthExact, doubtStored) === "MinorCareerNotice";
}

/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawSwitchOffKeepsTheMinorNotice(app: string, teenReady: boolean, birthExact: boolean, doubtStored: boolean): boolean {
  //@ ensures \result === true
  return !(app !== "love" && app !== "career") || minorNoticeFor(app, false, teenReady, birthExact, doubtStored) === "MinorSinglePlayerNotice";
}

/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawNoFriendPromiseWithDoubt(app: string, teenIntros: boolean, teenReady: boolean, birthExact: boolean): boolean {
  //@ ensures \result === true
  return minorNoticeFor(app, teenIntros, teenReady, birthExact, true) !== "MinorBirthdayNotice" && minorNoticeFor(app, teenIntros, teenReady, birthExact, true) !== "MinorTeenFriendNotice";
}

/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawTeenFriendNoticeNeedsAReadyTeen(app: string, teenIntros: boolean, teenReady: boolean, birthExact: boolean, doubtStored: boolean): boolean {
  //@ ensures \result === true
  return !(minorNoticeFor(app, teenIntros, teenReady, birthExact, doubtStored) === "MinorTeenFriendNotice") || (matchLane_teenFriendApp(app) && teenIntros && teenReady && birthExact && !doubtStored);
}

/** Story: Tell a teen what the text line does with their age / A minor hears which introductions the app makes (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawExactDateAloneNeedsAgeCheck(app: string): boolean {
  //@ ensures \result === true
  return !matchLane_teenFriendApp(app) || minorNoticeFor(app, true, false, true, false) === "MinorAgeCheckNotice";
}

/** Story: Tell a teen what the text line does with their age / A minor on slop.date or peon.biz hears once what they get (spec/textEnrollment.md) @throws {never} */
//@ pure
export function soloTeenApp(app: string): boolean {
  return app === "love" || app === "career";
}

/** Story: Tell a teen what the text line does with their age / A minor on slop.date or peon.biz hears once what they get (spec/textEnrollment.md) @throws {never} */
//@ pure
export function minorScopeNoticeDue(minorNow: boolean, soloApp: boolean, alreadyTold: boolean): boolean {
  return minorNow && soloApp && !alreadyTold;
}

/** Story: Tell a teen what the text line does with their age / A minor on slop.date or peon.biz hears once what they get (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawScopeNoticeOnce(minorNow: boolean, soloApp: boolean): boolean {
  //@ ensures \result === true
  return !minorScopeNoticeDue(minorNow, soloApp, true);
}

/** Story: Tell a teen what the text line does with their age / A minor on slop.date or peon.biz hears once what they get (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawAdultHearsNoScopeNotice(soloApp: boolean, alreadyTold: boolean): boolean {
  //@ ensures \result === true
  return !minorScopeNoticeDue(false, soloApp, alreadyTold);
}

/** Story: Tell a teen what the text line does with their age / A minor on slop.date or peon.biz hears once what they get (spec/textEnrollment.md) @throws {never} */
//@ pure
export function scopeNoticeTurnOpens(turnOpen: boolean, toldThisTurn: boolean): boolean {
  return turnOpen && !toldThisTurn;
}

/** Story: Tell a teen what the text line does with their age / A minor on slop.date or peon.biz hears once what they get (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawScopeNoticeAnswersTheTurn(turnOpen: boolean): boolean {
  //@ ensures \result === true
  return !scopeNoticeTurnOpens(turnOpen, true);
}

/** Story: Tell a teen what the text line does with their age / A minor on slop.date or peon.biz hears once what they get (spec/textEnrollment.md) @throws {never} */
//@ pure
export function lawFriendAppsAreNotSolo(app: string): boolean {
  //@ ensures \result === true
  return !matchLane_teenFriendApp(app) || !soloTeenApp(app);
}

function adapter_field_textEnrollment(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: TextJoin, event: Event): boolean {
  if (event.type === "checkJoinBan") return canCheckJoinBan(current);
  if (event.type === "checkInvitation") return canCheckInvitation(current);
  if (event.type === "readJoinAnswer") return canReadJoinAnswer(current);
  if (event.type === "recordStatedAge") return canRecordStatedAge(current);
  if (event.type === "checkTextJoinAge") return canCheckTextJoinAge(current);
  if (event.type === "recordTextMembership") return canRecordTextMembership(current);
  if (event.type === "recordWelcome") return canRecordWelcome(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: TextJoin, event: Event): TextJoin {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkJoinBan") return canCheckJoinBan(current) ? checkJoinBan(current, event.banned) : current;
  if (event.type === "checkInvitation") return canCheckInvitation(current) ? checkInvitation(current, event.inviteOnly, event.invited, event.sharedNetwork, event.hasAge) : current;
  if (event.type === "readJoinAnswer") return canReadJoinAnswer(current) ? readJoinAnswer(current, event.answerFacts) : current;
  if (event.type === "recordStatedAge") return canRecordStatedAge(current) ? recordStatedAge(current) : current;
  if (event.type === "checkTextJoinAge") return canCheckTextJoinAge(current) ? checkTextJoinAge(current, event.ageAllowed) : current;
  if (event.type === "recordTextMembership") return canRecordTextMembership(current) ? recordTextMembership(current, event.membershipActive) : current;
  if (event.type === "recordWelcome") return canRecordWelcome(current) ? recordWelcome(current, event.hasOtherApp, event.sharedNetwork, event.invited) : current;
  return current;
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    const parse_JoinAnswerFacts = (v: unknown): JoinAnswerFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "hasAge") ? o0["hasAge"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "hasName") ? o0["hasName"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "invalidHome") ? o0["invalidHome"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "floorRefused") ? o0["floorRefused"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { hasAge: f0_v0, hasName: f0_v1, invalidHome: f0_v2, floorRefused: f0_v3 }; };
    if (type === "checkJoinBan") { const r0 = Object.hasOwn(raw, "banned") ? raw["banned"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkJoinBan", banned: p0 }; }
    if (type === "checkInvitation") { const r0 = Object.hasOwn(raw, "inviteOnly") ? raw["inviteOnly"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "invited") ? raw["invited"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "sharedNetwork") ? raw["sharedNetwork"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "hasAge") ? raw["hasAge"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "checkInvitation", inviteOnly: p0, invited: p1, sharedNetwork: p2, hasAge: p3 }; }
    if (type === "readJoinAnswer") { const r0 = Object.hasOwn(raw, "answerFacts") ? raw["answerFacts"] : undefined; const p0 = parse_JoinAnswerFacts(r0); if (p0 === undefined) return undefined; return { type: "readJoinAnswer", answerFacts: p0 }; }
    if (type === "recordStatedAge") return { type: "recordStatedAge" };
    if (type === "checkTextJoinAge") { const r0 = Object.hasOwn(raw, "ageAllowed") ? raw["ageAllowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkTextJoinAge", ageAllowed: p0 }; }
    if (type === "recordTextMembership") { const r0 = Object.hasOwn(raw, "membershipActive") ? raw["membershipActive"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordTextMembership", membershipActive: p0 }; }
    if (type === "recordWelcome") { const r0 = Object.hasOwn(raw, "hasOtherApp") ? raw["hasOtherApp"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "sharedNetwork") ? raw["sharedNetwork"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "invited") ? raw["invited"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "recordWelcome", hasOtherApp: p0, sharedNetwork: p1, invited: p2 }; }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): TextJoin | undefined {
  try {
    const parse_TextJoin = (v: unknown): TextJoin | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_textEnrollment(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingBan" || f0_r0 === "JoinHeld" || f0_r0 === "AwaitingInvite" || f0_r0 === "InviteRequired" || f0_r0 === "AwaitingAnswer" || f0_r0 === "AskForAge" || f0_r0 === "AskForHome" || f0_r0 === "AwaitingJoinAge" || f0_r0 === "RefuseAge" || f0_r0 === "AskForName" || f0_r0 === "AwaitingMember" || f0_r0 === "AwaitingWelcome" || f0_r0 === "JoinedWaitlist" || f0_r0 === "JoinedWithShare" || f0_r0 === "JoinedWithLookingFor" || f0_r0 === "JoinedWithoutFollowUp" || f0_r0 === "AwaitingAgeRecord" || f0_r0 === "AwaitingInviteAgeRecord") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_textEnrollment(o0, "ageAllowed"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_textEnrollment(o0, "hasName"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_textEnrollment(o0, "invalidHome"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_textEnrollment(o0, "hasAge"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_textEnrollment(o0, "ageRecorded"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_textEnrollment(o0, "floorRefused"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { phase: f0_v0, ageAllowed: f0_v1, hasName: f0_v2, invalidHome: f0_v3, hasAge: f0_v4, ageRecorded: f0_v5, floorRefused: f0_v6 }; };
    const parsed: TextJoin | undefined = parse_TextJoin(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): TextJoin {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_textEnrollment(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
