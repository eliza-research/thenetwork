// GENERATED from spec/consoleWorkspace.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type CasePhase as safetyCase_CasePhase, type SafetyCase as safetyCase_SafetyCase, type StaffActionResult as safetyCase_StaffActionResult, type ReportPhase as safetyCase_ReportPhase, type ReportDecision as safetyCase_ReportDecision, type SharedReportRoute as safetyCase_SharedReportRoute, initial as safetyCase_initial, canRecordCaseEvent as safetyCase_canRecordCaseEvent, recordCaseEvent as safetyCase_recordCaseEvent, lawDecayNeverOpensCase as safetyCase_lawDecayNeverOpensCase, liveCase as safetyCase_liveCase, canMarkCaseHeld as safetyCase_canMarkCaseHeld, markCaseHeld as safetyCase_markCaseHeld, canMarkCaseLifted as safetyCase_canMarkCaseLifted, markCaseLifted as safetyCase_markCaseLifted, canCloseCase as safetyCase_canCloseCase, closeCase as safetyCase_closeCase, stepClosedCaseStaysClosed as safetyCase_stepClosedCaseStaysClosed, sometimesCaseCloses as safetyCase_sometimesCaseCloses, sometimesCaseWasLifted as safetyCase_sometimesCaseWasLifted, holdLiftResult as safetyCase_holdLiftResult, caseCloseResult as safetyCase_caseCloseResult, holdAuthority as safetyCase_holdAuthority, holdSubjectKnown as safetyCase_holdSubjectKnown, immediateDangerReply as safetyCase_immediateDangerReply, lawEmergencyReplyRequiresOwnText as safetyCase_lawEmergencyReplyRequiresOwnText, lawEmergencyReplyRequiresCurrentDanger as safetyCase_lawEmergencyReplyRequiresCurrentDanger, emergencyCheckInReport as safetyCase_emergencyCheckInReport, lawEmergencyCheckInNeedsReceipt as safetyCase_lawEmergencyCheckInNeedsReceipt, safetyRequestMayResolveTarget as safetyCase_safetyRequestMayResolveTarget, lawConditionalSafetyRequestCannotResolveTarget as safetyCase_lawConditionalSafetyRequestCannotResolveTarget, acceptsReportEvidence as safetyCase_acceptsReportEvidence, lawCasualContactDoesNotEstablishHarm as safetyCase_lawCasualContactDoesNotEstablishHarm, lawDeniedEvidenceDoesNotEstablishHarm as safetyCase_lawDeniedEvidenceDoesNotEstablishHarm, acceptsMinorReportEvidence as safetyCase_acceptsMinorReportEvidence, lawMinorReportNeedsAffirmation as safetyCase_lawMinorReportNeedsAffirmation, lawMinorReportNeedsAnEligibleSubject as safetyCase_lawMinorReportNeedsAnEligibleSubject, reportAfterDecision as safetyCase_reportAfterDecision, reportRestrictsMatching as safetyCase_reportRestrictsMatching, lawDecidedReportDoesNotRestrictMatching as safetyCase_lawDecidedReportDoesNotRestrictMatching, lawDismissedReportStaysDismissed as safetyCase_lawDismissedReportStaysDismissed, carryReportOnAppLeave as safetyCase_carryReportOnAppLeave, archivedReportHoldAllowed as safetyCase_archivedReportHoldAllowed, lawOnlyOpenReportsCarry as safetyCase_lawOnlyOpenReportsCarry, lawReportedMinorSignalSurvivesOrdinaryLeave as safetyCase_lawReportedMinorSignalSurvivesOrdinaryLeave, lawAccountErasureCarriesNoReport as safetyCase_lawAccountErasureCarriesNoReport, lawArchivedHoldRequiresExactSubject as safetyCase_lawArchivedHoldRequiresExactSubject, sharedReportRoute as safetyCase_sharedReportRoute, reportClarificationTimeCurrent as safetyCase_reportClarificationTimeCurrent, lawSharedReportRequiresOneChoice as safetyCase_lawSharedReportRequiresOneChoice, lawReportReplyCannotPredateQuestion as safetyCase_lawReportReplyCannotPredateQuestion, safetyQuestionIsCurrent as safetyCase_safetyQuestionIsCurrent, lawExpiredSafetyQuestionCannotAct as safetyCase_lawExpiredSafetyQuestionCannotAct, safetyQuestionAcceptsName as safetyCase_safetyQuestionAcceptsName, lawSafetyControlCannotNameTarget as safetyCase_lawSafetyControlCannotNameTarget, safetyQuestionAppliesTarget as safetyCase_safetyQuestionAppliesTarget, safetyQuestionExclusion as safetyCase_safetyQuestionExclusion, lawCompetingPromptNeedsExplicitSafetyExclusion as safetyCase_lawCompetingPromptNeedsExplicitSafetyExclusion, lawExplicitSafetyExclusionStillApplies as safetyCase_lawExplicitSafetyExclusionStillApplies, safetyReplyAfterExclusion as safetyCase_safetyReplyAfterExclusion, lawSafetyReplacementSendsOnlySeparateReply as safetyCase_lawSafetyReplacementSendsOnlySeparateReply, lawSafetyReplacementAloneDoesNotAnswerAnotherPrompt as safetyCase_lawSafetyReplacementAloneDoesNotAnswerAnotherPrompt, safetyQuestionResolves as safetyCase_safetyQuestionResolves, lawCompetingPromptKeepsUnresolvedSafety as safetyCase_lawCompetingPromptKeepsUnresolvedSafety, lawCancellationResolvesSafety as safetyCase_lawCancellationResolvesSafety, lawAllowedTargetResolvesSafety as safetyCase_lawAllowedTargetResolvesSafety, lawTargetExclusionClosesWithoutFiling as safetyCase_lawTargetExclusionClosesWithoutFiling, lawLongUnrelatedReplyKeepsSafety as safetyCase_lawLongUnrelatedReplyKeepsSafety, safetyQuestionUsesSoleOffer as safetyCase_safetyQuestionUsesSoleOffer, lawCompetingPromptCannotUseSoleSafetyOffer as safetyCase_lawCompetingPromptCannotUseSoleSafetyOffer, lawSoleSafetyOfferRequiresExactConfirmation as safetyCase_lawSoleSafetyOfferRequiresExactConfirmation, lawNamedSafetyAnswerCannotUseSoleOffer as safetyCase_lawNamedSafetyAnswerCannotUseSoleOffer, inboundAllowedAfterBan as safetyCase_inboundAllowedAfterBan, lawBanBlocksOrdinaryInbound as safetyCase_lawBanBlocksOrdinaryInbound, minorClearResult as safetyCase_minorClearResult, teenDoubtClearResult as safetyCase_teenDoubtClearResult, lawTeenDoubtClearNeverClearsABar as safetyCase_lawTeenDoubtClearNeverClearsABar, lawTeenDoubtClearNeverClearsOlderReport as safetyCase_lawTeenDoubtClearNeverClearsOlderReport, lawTeenDoubtClearNeedsExactTeenBirth as safetyCase_lawTeenDoubtClearNeedsExactTeenBirth, lawTeenDoubtClearRefusesAnAdultBirth as safetyCase_lawTeenDoubtClearRefusesAnAdultBirth, personMinorSignalOpen as safetyCase_personMinorSignalOpen, lawAnUnclearedMinorSignalHoldsThePerson as safetyCase_lawAnUnclearedMinorSignalHoldsThePerson, lawAClearAtOrAfterTheSignalEndsIt as safetyCase_lawAClearAtOrAfterTheSignalEndsIt, lawANewSignalAfterAClearHoldsAgain as safetyCase_lawANewSignalAfterAClearHoldsAgain, lawNoSignalHoldsNobody as safetyCase_lawNoSignalHoldsNobody, personMinorSignalEndsEverywhere as safetyCase_personMinorSignalEndsEverywhere, lawAnUnclearedMembershipKeepsThePersonSignal as safetyCase_lawAnUnclearedMembershipKeepsThePersonSignal, lawASignalAfterTheEarliestClearStays as safetyCase_lawASignalAfterTheEarliestClearStays, lawClearsAtOrAfterTheSignalEverywhereEndIt as safetyCase_lawClearsAtOrAfterTheSignalEverywhereEndIt, pairOpportunityClosesOnBlock as safetyCase_pairOpportunityClosesOnBlock, pairBlockCancellationGoesTo as safetyCase_pairBlockCancellationGoesTo, lawOtherOpportunitiesStay as safetyCase_lawOtherOpportunitiesStay, lawAClosedOpportunityStaysClosed as safetyCase_lawAClosedOpportunityStaysClosed, lawTheKnownActorGetsNoCancellation as safetyCase_lawTheKnownActorGetsNoCancellation, lawTheOthersOfABookingHearItIsOff as safetyCase_lawTheOthersOfABookingHearItIsOff, lawWithAnUnknownActorEveryParticipantHears as safetyCase_lawWithAnUnknownActorEveryParticipantHears, lawNoCancellationBeforeABooking as safetyCase_lawNoCancellationBeforeABooking } from "./safetyCase.ts";
import { type AgeSide as friendIntroAge_AgeSide } from "./friendIntroAge.ts";
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings } from "./memberAge.ts";

/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type WorkMode = "SimulatedWorld" | "RealWithService" | "RealWithoutService";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export interface StaffView { mode: WorkMode; safety: boolean; admin: boolean; analyst: boolean; simRole: boolean; globalPii: boolean }
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type HeldStatus = "HeldEmpty" | "HeldWaiting" | "HeldSending" | "HeldReleased" | "HeldRejected";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type HeldChoice = "ReleaseHeld" | "RejectHeld";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export interface HeldRow { status: HeldStatus; choice: HeldChoice; photo: boolean; minorHidden: boolean; reasonReady: boolean; photoLoaded: boolean; photoReviewed: boolean }
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type CaseRowStatus = "CaseRowEmpty" | "CaseRowOpen" | "CaseRowClosed";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type CaseStep = "LiftStep" | "CloseStep";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export interface CaseRow { status: CaseRowStatus; onHold: boolean; expanded: boolean; caseSending: boolean; caseStep: CaseStep }
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type ReportStep = "HoldPersonStep" | "BanPhoneStep" | "BanPersonStep" | "DismissStep" | "ClearMinorStep";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export interface ReportRow { present: boolean; status: safetyCase_ReportPhase; minorReport: boolean; noteReady: boolean; reportSending: boolean; reportStep: ReportStep }
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type RequestSegment = "OpenSegment" | "FulfilledSegment" | "NoneSegment" | "AnsweredSegment" | "AllSegment";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type ConfigPhase = "ConfigLoading" | "ConfigShown" | "ConfigConfirming" | "ConfigSaving" | "ConfigFailed";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export interface ConfigEditor { phase: ConfigPhase; matchingOn: boolean; packLocked: boolean; changeable: boolean; saved: boolean }
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type AuditPhase = "AuditClosed" | "AuditLoading" | "AuditShown" | "AuditFailed";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type TrayPhase = "TrayIdle" | "TraySending" | "TrayProposed";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export type RevealPhase = "RevealHidden" | "RevealDrafting" | "RevealSending" | "RevealGranted";
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export interface RevealForm { phase: RevealPhase; reasonReady: boolean; minutes: number }
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export interface Workspace { staff: StaffView; held: HeldRow; caseRow: CaseRow; report: ReportRow; requestSegment: RequestSegment; config: ConfigEditor; audit: AuditPhase; tray: TrayPhase; worldMenuOpen: boolean; worldEventSent: boolean; reveal: RevealForm }
/** Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view (spec/consoleWorkspace.md) */
export type WorkPanel = "HeldPanel" | "CasesPanel" | "ReportsPanel" | "RequestsPanel" | "ConfigPanel" | "AuditPanel" | "LabPanel" | "BiasPanel" | "GatheringPanel";
/** Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view (spec/consoleWorkspace.md) */
export type PanelAnswer = "NotAnswered" | "AnswerRows" | "AnswerForbidden" | "AnswerMissing" | "AnswerFailed";
/** Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view (spec/consoleWorkspace.md) */
export type PanelView = "PanelLoading" | "PanelForbidden" | "PanelUnavailable" | "PanelFailed" | "PanelEmpty" | "PanelRows";
/** Story: See what members asked for / The request segments group the outcomes (spec/consoleWorkspace.md) */
export type RequestOutcome = "ProbingOutcome" | "OpenOutcome" | "FulfilledOutcome" | "BookedOutcome" | "NoneOutcome" | "AnsweredOutcome";
/** Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it (spec/consoleWorkspace.md) */
export type ConfigControl = "SwitchControl" | "LockedNote" | "AdminOnlyNote" | "ReadOnlyNote";
/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) */
export type WorldEvent = "GoSilent" | "ForceFlake" | "TextStop";

/** One variant per transition in the spec. */
export type Event =
  | { type: "receiveViewer"; viewMode: WorkMode; safetyRole: boolean; adminRole: boolean; analystRole: boolean; simRoleHeld: boolean; globalPiiShown: boolean }
  | { type: "receiveHeldText"; photoItem: boolean; minorItem: boolean }
  | { type: "typeHeldReason"; reasonChars: number }
  | { type: "loadHeldPhoto"; loaded: boolean }
  | { type: "markPhotoReviewed"; reviewed: boolean }
  | { type: "decideHeld"; choice: HeldChoice }
  | { type: "receiveHeldAnswer"; accepted: boolean }
  | { type: "receiveCase"; heldCase: boolean }
  | { type: "toggleCaseRow" }
  | { type: "actOnCase"; caseStep: CaseStep }
  | { type: "receiveCaseAnswer"; accepted: boolean }
  | { type: "receiveReport"; minorKind: boolean }
  | { type: "typeReportNote"; noteChars: number }
  | { type: "actOnReport"; reportStep: ReportStep }
  | { type: "receiveReportAnswer"; accepted: boolean }
  | { type: "chooseRequestSegment"; segment: RequestSegment }
  | { type: "receiveConfig"; matchingEnabled: boolean; locked: boolean; canChange: boolean }
  | { type: "pressMatchingSwitch" }
  | { type: "endConfirmation" }
  | { type: "confirmMatchingSwitch" }
  | { type: "receiveSwitchAnswer"; accepted: boolean }
  | { type: "loadAudit" }
  | { type: "receiveAudit"; loaded: boolean }
  | { type: "submitProposal"; pickCount: number; minorPicked: boolean; sparksLeft: number; gameOver: boolean }
  | { type: "receiveProposalAnswer"; accepted: boolean }
  | { type: "openWorldMenu" }
  | { type: "closeWorldMenu" }
  | { type: "sendWorldEvent"; worldEvent: WorldEvent }
  | { type: "startReveal" }
  | { type: "typeRevealReason"; reasonChars: number }
  | { type: "chooseRevealMinutes"; minutes: number }
  | { type: "cancelReveal" }
  | { type: "submitReveal" }
  | { type: "receiveRevealAnswer"; granted: boolean }
  | { type: "endReveal" }
  | { type: "expireReveal" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/consoleWorkspace.md","transitions":{"receiveViewer":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","receiveHeldText":"Story: Decide a held text with a reason / A held text waits for a reason of five characters or more","typeHeldReason":"Story: Decide a held text with a reason / A held text waits for a reason of five characters or more","loadHeldPhoto":"Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review","markPhotoReviewed":"Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review","decideHeld":"Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason","receiveHeldAnswer":"Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason","receiveCase":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","toggleCaseRow":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","actOnCase":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","receiveCaseAnswer":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","receiveReport":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","typeReportNote":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","actOnReport":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","receiveReportAnswer":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","chooseRequestSegment":"Story: See what members asked for / The request segments group the outcomes","receiveConfig":"Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it","pressMatchingSwitch":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","endConfirmation":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","confirmMatchingSwitch":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","receiveSwitchAnswer":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","loadAudit":"Story: Read the audit log as an admin / Only an admin loads the audit log","receiveAudit":"Story: Read the audit log as an admin / Only an admin loads the audit log","submitProposal":"Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left","receiveProposalAnswer":"Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left","openWorldMenu":"Story: Play the simulated world / The world menu exists only in the simulated world","closeWorldMenu":"Story: Play the simulated world / The world menu exists only in the simulated world","sendWorldEvent":"Story: Play the simulated world / The world menu exists only in the simulated world","startReveal":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","typeRevealReason":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","chooseRevealMinutes":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","cancelReveal":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","submitReveal":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","receiveRevealAnswer":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","endReveal":"Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes","expireReveal":"Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes"},"guards":{"receiveHeldText":"Story: Decide a held text with a reason / A held text waits for a reason of five characters or more","typeHeldReason":"Story: Decide a held text with a reason / A held text waits for a reason of five characters or more","loadHeldPhoto":"Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review","markPhotoReviewed":"Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review","decideHeld":"Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason","receiveHeldAnswer":"Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason","receiveCase":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","toggleCaseRow":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","actOnCase":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","receiveCaseAnswer":"Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it","receiveReport":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","typeReportNote":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","actOnReport":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","receiveReportAnswer":"Story: Act on safety cases and reports / A report decision needs a note and the Network service","receiveConfig":"Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it","pressMatchingSwitch":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","endConfirmation":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","confirmMatchingSwitch":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","receiveSwitchAnswer":"Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves","loadAudit":"Story: Read the audit log as an admin / Only an admin loads the audit log","receiveAudit":"Story: Read the audit log as an admin / Only an admin loads the audit log","submitProposal":"Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left","receiveProposalAnswer":"Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left","openWorldMenu":"Story: Play the simulated world / The world menu exists only in the simulated world","closeWorldMenu":"Story: Play the simulated world / The world menu exists only in the simulated world","sendWorldEvent":"Story: Play the simulated world / The world menu exists only in the simulated world","startReveal":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","typeRevealReason":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","chooseRevealMinutes":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","cancelReveal":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","submitReveal":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","receiveRevealAnswer":"Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason","endReveal":"Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes","expireReveal":"Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes"},"schemas":{"WorkMode":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","StaffView":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","HeldStatus":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","HeldChoice":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","HeldRow":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","CaseRowStatus":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","CaseStep":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","CaseRow":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","ReportStep":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","ReportRow":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","RequestSegment":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","ConfigPhase":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","ConfigEditor":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","AuditPhase":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","TrayPhase":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","RevealPhase":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","RevealForm":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","Workspace":"Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again","WorkPanel":"Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view","PanelAnswer":"Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view","PanelView":"Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view","RequestOutcome":"Story: See what members asked for / The request segments group the outcomes","ConfigControl":"Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it","WorldEvent":"Story: Play the simulated world / The world menu exists only in the simulated world"}};

/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export const minReasonChars: number = 5;
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export const maxRevealMinutes: number = 15;
/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) */
export const initial: Workspace = { staff: ({ mode: "RealWithoutService", safety: false, admin: false, analyst: false, simRole: false, globalPii: false } as StaffView), held: ({ status: "HeldEmpty", choice: "RejectHeld", photo: false, minorHidden: false, reasonReady: false, photoLoaded: false, photoReviewed: false } as HeldRow), caseRow: ({ status: "CaseRowEmpty", onHold: false, expanded: false, caseSending: false, caseStep: "CloseStep" } as CaseRow), report: ({ present: false, status: "ReportOpen", minorReport: false, noteReady: false, reportSending: false, reportStep: "DismissStep" } as ReportRow), requestSegment: "OpenSegment", config: ({ phase: "ConfigLoading", matchingOn: false, packLocked: false, changeable: false, saved: false } as ConfigEditor), audit: "AuditClosed", tray: "TrayIdle", worldMenuOpen: false, worldEventSent: false, reveal: ({ phase: "RevealHidden", reasonReady: false, minutes: maxRevealMinutes } as RevealForm) };
/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) */
export const minProposalPicks: number = 2;
/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) */
export const revealMinuteChoices: number[] = [5, 10, 15];

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Workspace): boolean {
  return alwaysAdminHoldsEveryRole(current) && alwaysSimulatedWorldShowsNoRealData(current) && alwaysReleaseWasReleasable(current) && alwaysHiddenMinorTextIsNeverReleased(current) && alwaysCaseActionNeedsAnActingSafetyViewer(current) && alwaysBanNeedsTheService(current) && alwaysASentReportDecisionIsAllowed(current) && alwaysReportDecisionNeedsANote(current) && alwaysSavingNeedsTheSwitch(current) && alwaysConfigNeedsTheAnalystRole(current) && alwaysSavedSwitchWasShown(current) && alwaysAuditLogNeedsAnAdmin(current) && alwaysTrayWorkIsSimulated(current) && alwaysWorldMenuIsSimulated(current) && alwaysRevealHasAReasonAndALimit(current) && alwaysRevealLengthIsAChoice(current);
}

/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveViewer(w: Workspace, viewMode: WorkMode, safetyRole: boolean, adminRole: boolean, analystRole: boolean, simRoleHeld: boolean, globalPiiShown: boolean): Workspace {
  //@ ensures (inv(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w)) ==> stepNewViewerClosesForms(w, "receiveViewer", \result)
  //@ ensures (inv(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveViewer", \result)
  //@ ensures (inv(w)) ==> stepRevealFollowsAGrant(w, "receiveViewer", \result)
  return { ...initial, staff: ({ mode: viewMode, admin: adminRole, safety: safetyRole || adminRole, analyst: analystRole || adminRole, simRole: simRoleHeld || adminRole, globalPii: globalPiiShown && viewMode !== "SimulatedWorld" } as StaffView) };
}

/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function staffActs(staff: StaffView): boolean {
  return staff.mode !== "RealWithoutService";
}

/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysAdminHoldsEveryRole(w: Workspace): boolean {
  return !w.staff.admin || (w.staff.safety && w.staff.analyst && w.staff.simRole);
}

/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysSimulatedWorldShowsNoRealData(w: Workspace): boolean {
  return !(w.staff.mode === "SimulatedWorld") || !w.staff.globalPii;
}

/** Story: Work only in the panels my role and mode allow / A new viewer or mode starts every panel again (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function stepNewViewerClosesForms(before: Workspace, via: string, after: Workspace): boolean {
  return !(via === "receiveViewer") || (after.tray === "TrayIdle" && !after.worldMenuOpen && after.reveal.phase === "RevealHidden" && after.audit === "AuditClosed" && after.config.phase === "ConfigLoading");
}

/** Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function panelView(panel: WorkPanel, answer: PanelAnswer, rowCount: number): PanelView {
  return answer === "NotAnswered" ? "PanelLoading" : (answer === "AnswerForbidden" ? "PanelForbidden" : (answer === "AnswerMissing" && (panel === "HeldPanel" || panel === "BiasPanel" || panel === "GatheringPanel") ? "PanelUnavailable" : (answer !== "AnswerRows" ? "PanelFailed" : (rowCount <= 0 ? "PanelEmpty" : "PanelRows"))));
}

/** Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawRefusedPanelShowsNoRows(panel: WorkPanel, rowCount: number): boolean {
  //@ ensures \result === true
  return panelView(panel, "AnswerForbidden", rowCount) === "PanelForbidden";
}

/** Story: Work only in the panels my role and mode allow / Each panel shows a loading, refused, unavailable, failed, empty or full view (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawRowsNeedAnAnswer(panel: WorkPanel, answer: PanelAnswer, rowCount: number): boolean {
  //@ ensures \result === true
  return !(panelView(panel, answer, rowCount) === "PanelRows") || (answer === "AnswerRows" && rowCount > 0);
}

/** Story: Work only in the panels my role and mode allow / Each panel opens only for the roles that can read it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function panelAllowed(panel: WorkPanel, staff: StaffView): boolean {
  return panel === "HeldPanel" || panel === "CasesPanel" || panel === "ReportsPanel" ? staff.safety : (panel === "ConfigPanel" || panel === "LabPanel" ? staff.analyst : (panel === "AuditPanel" ? staff.admin : (panel === "BiasPanel" ? staff.analyst && staff.mode !== "SimulatedWorld" : (panel === "GatheringPanel" ? staff.admin && staff.mode === "RealWithService" : true))));
}

/** Story: Work only in the panels my role and mode allow / Each panel opens only for the roles that can read it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawAuditLogIsAdminOnly(staff: StaffView): boolean {
  //@ ensures \result === true
  return panelAllowed("AuditPanel", staff) === staff.admin;
}

/** Story: Work only in the panels my role and mode allow / Each panel opens only for the roles that can read it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawGatheringPanelNeedsARealAdmin(staff: StaffView): boolean {
  //@ ensures \result === true
  return panelAllowed("GatheringPanel", staff) === (staff.admin && staff.mode === "RealWithService");
}

/** Story: Decide a held text with a reason / A held text waits for a reason of five characters or more (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveHeldText(w: Workspace): boolean {
  return w.staff.safety && w.staff.mode === "RealWithService" && w.held.status !== "HeldSending";
}

/** Story: Decide a held text with a reason / A held text waits for a reason of five characters or more (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveHeldText(w: Workspace, photoItem: boolean, minorItem: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> stepNewViewerClosesForms(w, "receiveHeldText", \result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveHeldText", \result)
  //@ ensures (inv(w) && canReceiveHeldText(w)) ==> stepRevealFollowsAGrant(w, "receiveHeldText", \result)
  return { ...w, held: ({ status: "HeldWaiting", choice: "RejectHeld", photo: photoItem, minorHidden: minorItem, reasonReady: false, photoLoaded: false, photoReviewed: false } as HeldRow) };
}

/** Story: Decide a held text with a reason / A held text waits for a reason of five characters or more (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canTypeHeldReason(w: Workspace): boolean {
  return w.held.status === "HeldWaiting";
}

/** Story: Decide a held text with a reason / A held text waits for a reason of five characters or more (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function typeHeldReason(w: Workspace, reasonChars: number): Workspace {
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> stepNewViewerClosesForms(w, "typeHeldReason", \result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "typeHeldReason", \result)
  //@ ensures (inv(w) && canTypeHeldReason(w)) ==> stepRevealFollowsAGrant(w, "typeHeldReason", \result)
  return { ...w, held: ({ ...w.held, reasonReady: reasonChars >= minReasonChars, photoReviewed: false } as HeldRow) };
}

/** Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canLoadHeldPhoto(w: Workspace): boolean {
  return w.held.status === "HeldWaiting" && w.held.photo && w.held.reasonReady && !w.held.minorHidden;
}

/** Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function loadHeldPhoto(w: Workspace, loaded: boolean): Workspace {
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> stepNewViewerClosesForms(w, "loadHeldPhoto", \result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "loadHeldPhoto", \result)
  //@ ensures (inv(w) && canLoadHeldPhoto(w)) ==> stepRevealFollowsAGrant(w, "loadHeldPhoto", \result)
  return { ...w, held: ({ ...w.held, photoLoaded: loaded, photoReviewed: false } as HeldRow) };
}

/** Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canMarkPhotoReviewed(w: Workspace): boolean {
  return w.held.status === "HeldWaiting" && w.held.photoLoaded;
}

/** Story: Decide a held text with a reason / A held photo is released only after staff load it and confirm the review (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function markPhotoReviewed(w: Workspace, reviewed: boolean): Workspace {
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> stepNewViewerClosesForms(w, "markPhotoReviewed", \result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "markPhotoReviewed", \result)
  //@ ensures (inv(w) && canMarkPhotoReviewed(w)) ==> stepRevealFollowsAGrant(w, "markPhotoReviewed", \result)
  return { ...w, held: ({ ...w.held, photoReviewed: reviewed } as HeldRow) };
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function heldReleasable(held: HeldRow): boolean {
  return !held.minorHidden && (!held.photo || (held.photoLoaded && held.photoReviewed));
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canDecideHeld(w: Workspace, choice: HeldChoice): boolean {
  return w.held.status === "HeldWaiting" && w.staff.safety && w.staff.mode === "RealWithService" && w.held.reasonReady && (choice === "RejectHeld" || heldReleasable(w.held));
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function decideHeld(w: Workspace, choice: HeldChoice): Workspace {
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> stepNewViewerClosesForms(w, "decideHeld", \result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> stepSwitchChangesOnlyAfterSaving(w, "decideHeld", \result)
  //@ ensures (inv(w) && canDecideHeld(w, choice)) ==> stepRevealFollowsAGrant(w, "decideHeld", \result)
  return { ...w, held: ({ ...w.held, status: "HeldSending", choice: choice } as HeldRow) };
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveHeldAnswer(w: Workspace): boolean {
  return w.held.status === "HeldSending";
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveHeldAnswer(w: Workspace, accepted: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> stepNewViewerClosesForms(w, "receiveHeldAnswer", \result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveHeldAnswer", \result)
  //@ ensures (inv(w) && canReceiveHeldAnswer(w)) ==> stepRevealFollowsAGrant(w, "receiveHeldAnswer", \result)
  return { ...w, held: ({ ...w.held, status: !accepted ? "HeldWaiting" : (w.held.choice === "ReleaseHeld" ? "HeldReleased" : "HeldRejected") } as HeldRow) };
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysReleaseWasReleasable(w: Workspace): boolean {
  return !(w.held.status === "HeldReleased" || (w.held.status === "HeldSending" && w.held.choice === "ReleaseHeld")) || (heldReleasable(w.held) && w.held.reasonReady);
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysHiddenMinorTextIsNeverReleased(w: Workspace): boolean {
  return !w.held.minorHidden || w.held.status !== "HeldReleased";
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesHeldTextReleased(w: Workspace): boolean {
  return w.held.status === "HeldReleased";
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesHeldPhotoReleased(w: Workspace): boolean {
  return w.held.status === "HeldReleased" && w.held.photo;
}

/** Story: Decide a held text with a reason / Release needs a releasable text, and reject needs only a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesHeldTextRejected(w: Workspace): boolean {
  return w.held.status === "HeldRejected";
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveCase(w: Workspace): boolean {
  return w.staff.safety && !w.caseRow.caseSending;
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveCase(w: Workspace, heldCase: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> stepNewViewerClosesForms(w, "receiveCase", \result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveCase", \result)
  //@ ensures (inv(w) && canReceiveCase(w)) ==> stepRevealFollowsAGrant(w, "receiveCase", \result)
  return { ...w, caseRow: ({ status: "CaseRowOpen", onHold: heldCase, expanded: false, caseSending: false, caseStep: "CloseStep" } as CaseRow) };
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canToggleCaseRow(w: Workspace): boolean {
  return w.caseRow.status !== "CaseRowEmpty";
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function toggleCaseRow(w: Workspace): Workspace {
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> stepNewViewerClosesForms(w, "toggleCaseRow", \result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "toggleCaseRow", \result)
  //@ ensures (inv(w) && canToggleCaseRow(w)) ==> stepRevealFollowsAGrant(w, "toggleCaseRow", \result)
  return { ...w, caseRow: ({ ...w.caseRow, expanded: !w.caseRow.expanded } as CaseRow) };
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canActOnCase(w: Workspace, caseStep: CaseStep): boolean {
  return w.caseRow.expanded && w.caseRow.status === "CaseRowOpen" && !w.caseRow.caseSending && w.staff.safety && staffActs(w.staff) && (!(caseStep === "LiftStep") || w.caseRow.onHold);
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function actOnCase(w: Workspace, caseStep: CaseStep): Workspace {
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> stepNewViewerClosesForms(w, "actOnCase", \result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> stepSwitchChangesOnlyAfterSaving(w, "actOnCase", \result)
  //@ ensures (inv(w) && canActOnCase(w, caseStep)) ==> stepRevealFollowsAGrant(w, "actOnCase", \result)
  return { ...w, caseRow: ({ ...w.caseRow, caseSending: true, caseStep: caseStep } as CaseRow) };
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveCaseAnswer(w: Workspace): boolean {
  return w.caseRow.caseSending;
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveCaseAnswer(w: Workspace, accepted: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> stepNewViewerClosesForms(w, "receiveCaseAnswer", \result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveCaseAnswer", \result)
  //@ ensures (inv(w) && canReceiveCaseAnswer(w)) ==> stepRevealFollowsAGrant(w, "receiveCaseAnswer", \result)
  const local_0: CaseRow = w.caseRow;
  return { ...w, caseRow: ({ ...local_0, caseSending: false, onHold: accepted && local_0.caseStep === "LiftStep" ? false : local_0.onHold, status: accepted && local_0.caseStep === "CloseStep" ? "CaseRowClosed" : local_0.status } as CaseRow) };
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysCaseActionNeedsAnActingSafetyViewer(w: Workspace): boolean {
  return !w.caseRow.caseSending || (w.staff.safety && staffActs(w.staff) && w.caseRow.status === "CaseRowOpen");
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesCaseClosed(w: Workspace): boolean {
  return w.caseRow.status === "CaseRowClosed";
}

/** Story: Act on safety cases and reports / A case row opens, and a safety viewer lifts its hold or closes it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesHoldLifted(w: Workspace): boolean {
  return w.caseRow.status === "CaseRowOpen" && !w.caseRow.onHold && w.caseRow.caseStep === "LiftStep";
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function reportStepAllowed(reportStep: ReportStep, mode: WorkMode, minorReport: boolean): boolean {
  return reportStep === "ClearMinorStep" ? minorReport && mode !== "RealWithoutService" : mode === "RealWithService";
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function reportDecision(reportStep: ReportStep): safetyCase_ReportDecision {
  return reportStep === "HoldPersonStep" ? "HoldReport" : (reportStep === "BanPhoneStep" || reportStep === "BanPersonStep" ? "BanReport" : "DismissReport");
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function reportOutcome(reportStep: ReportStep): safetyCase_ReportPhase {
  return safetyCase_reportAfterDecision("ReportOpen", reportDecision(reportStep), true, true);
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveReport(w: Workspace): boolean {
  return w.staff.safety && !w.report.reportSending;
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveReport(w: Workspace, minorKind: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> stepNewViewerClosesForms(w, "receiveReport", \result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveReport", \result)
  //@ ensures (inv(w) && canReceiveReport(w)) ==> stepRevealFollowsAGrant(w, "receiveReport", \result)
  return { ...w, report: ({ present: true, status: "ReportOpen", minorReport: minorKind, noteReady: false, reportSending: false, reportStep: "DismissStep" } as ReportRow) };
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function reportOpen(w: Workspace): boolean {
  return w.report.present && w.report.status === "ReportOpen";
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canTypeReportNote(w: Workspace): boolean {
  return reportOpen(w) && !w.report.reportSending;
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function typeReportNote(w: Workspace, noteChars: number): Workspace {
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> stepNewViewerClosesForms(w, "typeReportNote", \result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "typeReportNote", \result)
  //@ ensures (inv(w) && canTypeReportNote(w)) ==> stepRevealFollowsAGrant(w, "typeReportNote", \result)
  return { ...w, report: ({ ...w.report, noteReady: noteChars >= minReasonChars } as ReportRow) };
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canActOnReport(w: Workspace, reportStep: ReportStep): boolean {
  return reportOpen(w) && !w.report.reportSending && w.staff.safety && w.report.noteReady && reportStepAllowed(reportStep, w.staff.mode, w.report.minorReport);
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function actOnReport(w: Workspace, reportStep: ReportStep): Workspace {
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> stepNewViewerClosesForms(w, "actOnReport", \result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> stepSwitchChangesOnlyAfterSaving(w, "actOnReport", \result)
  //@ ensures (inv(w) && canActOnReport(w, reportStep)) ==> stepRevealFollowsAGrant(w, "actOnReport", \result)
  return { ...w, report: ({ ...w.report, reportSending: true, reportStep: reportStep } as ReportRow) };
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveReportAnswer(w: Workspace): boolean {
  return w.report.reportSending;
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveReportAnswer(w: Workspace, accepted: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> stepNewViewerClosesForms(w, "receiveReportAnswer", \result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveReportAnswer", \result)
  //@ ensures (inv(w) && canReceiveReportAnswer(w)) ==> stepRevealFollowsAGrant(w, "receiveReportAnswer", \result)
  return { ...w, report: ({ ...w.report, reportSending: false, status: accepted ? reportOutcome(w.report.reportStep) : w.report.status } as ReportRow) };
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysBanNeedsTheService(w: Workspace): boolean {
  return !(w.report.status === "ReportBanned" || w.report.status === "ReportHeld") || (w.report.present && w.staff.mode === "RealWithService");
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysASentReportDecisionIsAllowed(w: Workspace): boolean {
  return !w.report.reportSending || (w.report.present && reportStepAllowed(w.report.reportStep, w.staff.mode, w.report.minorReport));
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysReportDecisionNeedsANote(w: Workspace): boolean {
  return !(w.report.reportSending || w.report.status !== "ReportOpen") || (w.report.present && w.report.noteReady);
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawClearMinorNeedsAMinorReport(mode: WorkMode): boolean {
  //@ ensures \result === true
  return !reportStepAllowed("ClearMinorStep", mode, false);
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawReadOnlyDataTakesNoReportDecision(reportStep: ReportStep, minorReport: boolean): boolean {
  //@ ensures \result === true
  return !reportStepAllowed(reportStep, "RealWithoutService", minorReport);
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawEveryReportStepLeavesTheOpenStatus(reportStep: ReportStep): boolean {
  //@ ensures \result === true
  return reportOutcome(reportStep) !== "ReportOpen";
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesReportBanned(w: Workspace): boolean {
  return w.report.status === "ReportBanned";
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesReportHeld(w: Workspace): boolean {
  return w.report.status === "ReportHeld";
}

/** Story: Act on safety cases and reports / A report decision needs a note and the Network service (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesReportDismissed(w: Workspace): boolean {
  return w.report.status === "ReportDismissed";
}

/** Story: See what members asked for / The request segments group the outcomes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function requestShown(requestOutcome: RequestOutcome, segment: RequestSegment): boolean {
  return segment === "AllSegment" ? true : (segment === "OpenSegment" ? requestOutcome === "ProbingOutcome" || requestOutcome === "OpenOutcome" : (segment === "FulfilledSegment" ? requestOutcome === "FulfilledOutcome" || requestOutcome === "BookedOutcome" : (segment === "NoneSegment" ? requestOutcome === "NoneOutcome" : requestOutcome === "AnsweredOutcome")));
}

/** Story: See what members asked for / The request segments group the outcomes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function chooseRequestSegment(w: Workspace, segment: RequestSegment): Workspace {
  //@ ensures (inv(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w)) ==> stepNewViewerClosesForms(w, "chooseRequestSegment", \result)
  //@ ensures (inv(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "chooseRequestSegment", \result)
  //@ ensures (inv(w)) ==> stepRevealFollowsAGrant(w, "chooseRequestSegment", \result)
  return { ...w, requestSegment: segment };
}

/** Story: See what members asked for / The request segments group the outcomes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawEveryOutcomeHasASegment(requestOutcome: RequestOutcome): boolean {
  //@ ensures \result === true
  return requestShown(requestOutcome, "OpenSegment") || requestShown(requestOutcome, "FulfilledSegment") || requestShown(requestOutcome, "NoneSegment") || requestShown(requestOutcome, "AnsweredSegment");
}

/** Story: See what members asked for / The request segments group the outcomes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawAllShowsEveryOutcome(requestOutcome: RequestOutcome): boolean {
  //@ ensures \result === true
  return requestShown(requestOutcome, "AllSegment");
}

/** Story: See what members asked for / The request segments group the outcomes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesAllRequests(w: Workspace): boolean {
  return w.requestSegment === "AllSegment";
}

/** Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function configControl(changeable: boolean, adminRole: boolean, packLocked: boolean, matchingOn: boolean): ConfigControl {
  return packLocked && !matchingOn ? "LockedNote" : (changeable && adminRole ? "SwitchControl" : (changeable ? "AdminOnlyNote" : "ReadOnlyNote"));
}

/** Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function switchShown(w: Workspace): boolean {
  return w.config.phase !== "ConfigLoading" && configControl(w.config.changeable, w.staff.admin, w.config.packLocked, w.config.matchingOn) === "SwitchControl";
}

/** Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveConfig(w: Workspace): boolean {
  return w.staff.analyst && w.config.phase !== "ConfigSaving";
}

/** Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveConfig(w: Workspace, matchingEnabled: boolean, locked: boolean, canChange: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> stepNewViewerClosesForms(w, "receiveConfig", \result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveConfig", \result)
  //@ ensures (inv(w) && canReceiveConfig(w)) ==> stepRevealFollowsAGrant(w, "receiveConfig", \result)
  return { ...w, config: ({ phase: "ConfigShown", matchingOn: matchingEnabled, packLocked: locked, changeable: canChange, saved: false } as ConfigEditor) };
}

/** Story: Change the matching switch with a confirmation / The switch shows only to an admin who can change it (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawOnlyAdminsGetTheSwitch(changeable: boolean, packLocked: boolean, matchingOn: boolean): boolean {
  //@ ensures \result === true
  return configControl(changeable, false, packLocked, matchingOn) !== "SwitchControl";
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canPressMatchingSwitch(w: Workspace): boolean {
  return (w.config.phase === "ConfigShown" || w.config.phase === "ConfigFailed") && switchShown(w);
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function pressMatchingSwitch(w: Workspace): Workspace {
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> stepNewViewerClosesForms(w, "pressMatchingSwitch", \result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "pressMatchingSwitch", \result)
  //@ ensures (inv(w) && canPressMatchingSwitch(w)) ==> stepRevealFollowsAGrant(w, "pressMatchingSwitch", \result)
  return { ...w, config: ({ ...w.config, phase: "ConfigConfirming", saved: false } as ConfigEditor) };
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canEndConfirmation(w: Workspace): boolean {
  return w.config.phase === "ConfigConfirming";
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function endConfirmation(w: Workspace): Workspace {
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> stepNewViewerClosesForms(w, "endConfirmation", \result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "endConfirmation", \result)
  //@ ensures (inv(w) && canEndConfirmation(w)) ==> stepRevealFollowsAGrant(w, "endConfirmation", \result)
  return { ...w, config: ({ ...w.config, phase: "ConfigShown" } as ConfigEditor) };
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canConfirmMatchingSwitch(w: Workspace): boolean {
  return w.config.phase === "ConfigConfirming" && switchShown(w);
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function confirmMatchingSwitch(w: Workspace): Workspace {
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> stepNewViewerClosesForms(w, "confirmMatchingSwitch", \result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "confirmMatchingSwitch", \result)
  //@ ensures (inv(w) && canConfirmMatchingSwitch(w)) ==> stepRevealFollowsAGrant(w, "confirmMatchingSwitch", \result)
  return { ...w, config: ({ ...w.config, phase: "ConfigSaving" } as ConfigEditor) };
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveSwitchAnswer(w: Workspace): boolean {
  return w.config.phase === "ConfigSaving";
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveSwitchAnswer(w: Workspace, accepted: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> stepNewViewerClosesForms(w, "receiveSwitchAnswer", \result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveSwitchAnswer", \result)
  //@ ensures (inv(w) && canReceiveSwitchAnswer(w)) ==> stepRevealFollowsAGrant(w, "receiveSwitchAnswer", \result)
  return { ...w, config: ({ ...w.config, phase: accepted ? "ConfigShown" : "ConfigFailed", saved: accepted, matchingOn: accepted ? !w.config.matchingOn : w.config.matchingOn } as ConfigEditor) };
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysSavingNeedsTheSwitch(w: Workspace): boolean {
  return !(w.config.phase === "ConfigConfirming" || w.config.phase === "ConfigSaving") || switchShown(w);
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysConfigNeedsTheAnalystRole(w: Workspace): boolean {
  return !(w.config.phase !== "ConfigLoading") || w.staff.analyst;
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function stepSwitchChangesOnlyAfterSaving(before: Workspace, via: string, after: Workspace): boolean {
  return !(after.config.matchingOn !== before.config.matchingOn && via !== "receiveConfig" && via !== "receiveViewer") || (via === "receiveSwitchAnswer" && before.config.phase === "ConfigSaving");
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysSavedSwitchWasShown(w: Workspace): boolean {
  return !w.config.saved || (w.staff.admin && w.config.changeable);
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesSwitchSaved(w: Workspace): boolean {
  return w.config.saved;
}

/** Story: Change the matching switch with a confirmation / The first press asks for a confirmation and the second press saves (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesSwitchRefused(w: Workspace): boolean {
  return w.config.phase === "ConfigFailed";
}

/** Story: Read the audit log as an admin / Only an admin loads the audit log (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canLoadAudit(w: Workspace): boolean {
  return w.staff.admin && w.audit !== "AuditLoading";
}

/** Story: Read the audit log as an admin / Only an admin loads the audit log (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function loadAudit(w: Workspace): Workspace {
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> stepNewViewerClosesForms(w, "loadAudit", \result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "loadAudit", \result)
  //@ ensures (inv(w) && canLoadAudit(w)) ==> stepRevealFollowsAGrant(w, "loadAudit", \result)
  return { ...w, audit: "AuditLoading" };
}

/** Story: Read the audit log as an admin / Only an admin loads the audit log (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveAudit(w: Workspace): boolean {
  return w.audit === "AuditLoading";
}

/** Story: Read the audit log as an admin / Only an admin loads the audit log (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveAudit(w: Workspace, loaded: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> stepNewViewerClosesForms(w, "receiveAudit", \result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveAudit", \result)
  //@ ensures (inv(w) && canReceiveAudit(w)) ==> stepRevealFollowsAGrant(w, "receiveAudit", \result)
  return { ...w, audit: loaded ? "AuditShown" : "AuditFailed" };
}

/** Story: Read the audit log as an admin / Only an admin loads the audit log (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysAuditLogNeedsAnAdmin(w: Workspace): boolean {
  return !(w.audit !== "AuditClosed") || w.staff.admin;
}

/** Story: Read the audit log as an admin / Only an admin loads the audit log (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesAuditShown(w: Workspace): boolean {
  return w.audit === "AuditShown";
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function proposalFormShown(pickCount: number): boolean {
  return pickCount >= minProposalPicks;
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function groupProposal(pickCount: number): boolean {
  return pickCount > minProposalPicks;
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function proposeAllowed(pickCount: number, minorPicked: boolean, sparksLeft: number, gameOver: boolean): boolean {
  return proposalFormShown(pickCount) && pickCount <= 6 && !minorPicked && sparksLeft > 0 && !gameOver;
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawProposalNeedsTheForm(pickCount: number, minorPicked: boolean, sparksLeft: number, gameOver: boolean): boolean {
  //@ ensures \result === true
  return !proposeAllowed(pickCount, minorPicked, sparksLeft, gameOver) || proposalFormShown(pickCount);
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawAGroupShowsTheForm(pickCount: number): boolean {
  //@ ensures \result === true
  return !groupProposal(pickCount) || proposalFormShown(pickCount);
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function trayShown(staff: StaffView, pickCount: number): boolean {
  return staff.mode === "SimulatedWorld" && staff.simRole && pickCount > 0;
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canSubmitProposal(w: Workspace, pickCount: number, minorPicked: boolean, sparksLeft: number, gameOver: boolean): boolean {
  return w.tray !== "TraySending" && trayShown(w.staff, pickCount) && proposeAllowed(pickCount, minorPicked, sparksLeft, gameOver);
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function submitProposal(w: Workspace, pickCount: number, minorPicked: boolean, sparksLeft: number, gameOver: boolean): Workspace {
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> stepNewViewerClosesForms(w, "submitProposal", \result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> stepSwitchChangesOnlyAfterSaving(w, "submitProposal", \result)
  //@ ensures (inv(w) && canSubmitProposal(w, pickCount, minorPicked, sparksLeft, gameOver)) ==> stepRevealFollowsAGrant(w, "submitProposal", \result)
  return { ...w, tray: "TraySending" };
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveProposalAnswer(w: Workspace): boolean {
  return w.tray === "TraySending";
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveProposalAnswer(w: Workspace, accepted: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> stepNewViewerClosesForms(w, "receiveProposalAnswer", \result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveProposalAnswer", \result)
  //@ ensures (inv(w) && canReceiveProposalAnswer(w)) ==> stepRevealFollowsAGrant(w, "receiveProposalAnswer", \result)
  return { ...w, tray: accepted ? "TrayProposed" : "TrayIdle" };
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function lawMinorsAreNeverProposed(pickCount: number, sparksLeft: number, gameOver: boolean): boolean {
  //@ ensures \result === true
  return !proposeAllowed(pickCount, true, sparksLeft, gameOver);
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysTrayWorkIsSimulated(w: Workspace): boolean {
  return !(w.tray !== "TrayIdle") || (w.staff.mode === "SimulatedWorld" && w.staff.simRole);
}

/** Story: Play the simulated world / The propose tray sends a proposal for two to six adults with a spark left (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesProposed(w: Workspace): boolean {
  return w.tray === "TrayProposed";
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function worldMenuShown(staff: StaffView): boolean {
  return staff.mode === "SimulatedWorld" && staff.simRole;
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canOpenWorldMenu(w: Workspace): boolean {
  return worldMenuShown(w.staff) && !w.worldMenuOpen;
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function openWorldMenu(w: Workspace): Workspace {
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> stepNewViewerClosesForms(w, "openWorldMenu", \result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "openWorldMenu", \result)
  //@ ensures (inv(w) && canOpenWorldMenu(w)) ==> stepRevealFollowsAGrant(w, "openWorldMenu", \result)
  return { ...w, worldMenuOpen: true };
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canCloseWorldMenu(w: Workspace): boolean {
  return w.worldMenuOpen;
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function closeWorldMenu(w: Workspace): Workspace {
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> stepNewViewerClosesForms(w, "closeWorldMenu", \result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "closeWorldMenu", \result)
  //@ ensures (inv(w) && canCloseWorldMenu(w)) ==> stepRevealFollowsAGrant(w, "closeWorldMenu", \result)
  return { ...w, worldMenuOpen: false };
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canSendWorldEvent(w: Workspace, worldEvent: WorldEvent): boolean {
  return w.worldMenuOpen && worldMenuShown(w.staff);
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sendWorldEvent(w: Workspace, worldEvent: WorldEvent): Workspace {
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> stepNewViewerClosesForms(w, "sendWorldEvent", \result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> stepSwitchChangesOnlyAfterSaving(w, "sendWorldEvent", \result)
  //@ ensures (inv(w) && canSendWorldEvent(w, worldEvent)) ==> stepRevealFollowsAGrant(w, "sendWorldEvent", \result)
  return { ...w, worldMenuOpen: false, worldEventSent: true };
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysWorldMenuIsSimulated(w: Workspace): boolean {
  return !(w.worldMenuOpen || w.worldEventSent) || (w.staff.mode === "SimulatedWorld" && w.staff.simRole);
}

/** Story: Play the simulated world / The world menu exists only in the simulated world (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesWorldEventSent(w: Workspace): boolean {
  return w.worldEventSent;
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function revealOffered(staff: StaffView): boolean {
  return staff.safety && staff.mode !== "SimulatedWorld" && !staff.globalPii;
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canStartReveal(w: Workspace): boolean {
  return revealOffered(w.staff) && w.reveal.phase === "RevealHidden";
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function startReveal(w: Workspace): Workspace {
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> stepNewViewerClosesForms(w, "startReveal", \result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "startReveal", \result)
  //@ ensures (inv(w) && canStartReveal(w)) ==> stepRevealFollowsAGrant(w, "startReveal", \result)
  return { ...w, reveal: ({ phase: "RevealDrafting", reasonReady: false, minutes: maxRevealMinutes } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canTypeRevealReason(w: Workspace): boolean {
  return w.reveal.phase === "RevealDrafting";
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function typeRevealReason(w: Workspace, reasonChars: number): Workspace {
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> stepNewViewerClosesForms(w, "typeRevealReason", \result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "typeRevealReason", \result)
  //@ ensures (inv(w) && canTypeRevealReason(w)) ==> stepRevealFollowsAGrant(w, "typeRevealReason", \result)
  return { ...w, reveal: ({ ...w.reveal, reasonReady: reasonChars >= minReasonChars } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canChooseRevealMinutes(w: Workspace, minutes: number): boolean {
  return w.reveal.phase === "RevealDrafting" && revealMinuteChoices.includes(minutes);
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function chooseRevealMinutes(w: Workspace, minutes: number): Workspace {
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> stepNewViewerClosesForms(w, "chooseRevealMinutes", \result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> stepSwitchChangesOnlyAfterSaving(w, "chooseRevealMinutes", \result)
  //@ ensures (inv(w) && canChooseRevealMinutes(w, minutes)) ==> stepRevealFollowsAGrant(w, "chooseRevealMinutes", \result)
  return { ...w, reveal: ({ ...w.reveal, minutes: minutes } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canCancelReveal(w: Workspace): boolean {
  return w.reveal.phase === "RevealDrafting";
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function cancelReveal(w: Workspace): Workspace {
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> stepNewViewerClosesForms(w, "cancelReveal", \result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "cancelReveal", \result)
  //@ ensures (inv(w) && canCancelReveal(w)) ==> stepRevealFollowsAGrant(w, "cancelReveal", \result)
  return { ...w, reveal: ({ ...w.reveal, phase: "RevealHidden" } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canSubmitReveal(w: Workspace): boolean {
  return w.reveal.phase === "RevealDrafting" && w.reveal.reasonReady && revealOffered(w.staff);
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function submitReveal(w: Workspace): Workspace {
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> stepNewViewerClosesForms(w, "submitReveal", \result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "submitReveal", \result)
  //@ ensures (inv(w) && canSubmitReveal(w)) ==> stepRevealFollowsAGrant(w, "submitReveal", \result)
  return { ...w, reveal: ({ ...w.reveal, phase: "RevealSending" } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canReceiveRevealAnswer(w: Workspace): boolean {
  return w.reveal.phase === "RevealSending";
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function receiveRevealAnswer(w: Workspace, granted: boolean): Workspace {
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> stepNewViewerClosesForms(w, "receiveRevealAnswer", \result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "receiveRevealAnswer", \result)
  //@ ensures (inv(w) && canReceiveRevealAnswer(w)) ==> stepRevealFollowsAGrant(w, "receiveRevealAnswer", \result)
  return { ...w, reveal: ({ ...w.reveal, phase: granted ? "RevealGranted" : "RevealDrafting" } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysRevealHasAReasonAndALimit(w: Workspace): boolean {
  return !(w.reveal.phase === "RevealSending" || w.reveal.phase === "RevealGranted") || (w.reveal.reasonReady && revealMinuteChoices.includes(w.reveal.minutes) && revealOffered(w.staff));
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function alwaysRevealLengthIsAChoice(w: Workspace): boolean {
  return revealMinuteChoices.includes(w.reveal.minutes);
}

/** Story: Reveal one member's private data with a logged reason / A reveal needs real data, the safety role and a reason (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function stepRevealFollowsAGrant(before: Workspace, via: string, after: Workspace): boolean {
  return !(after.reveal.phase === "RevealGranted" && before.reveal.phase !== "RevealGranted") || (via === "receiveRevealAnswer" && before.reveal.phase === "RevealSending");
}

/** Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canEndReveal(w: Workspace): boolean {
  return w.reveal.phase === "RevealGranted";
}

/** Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function endReveal(w: Workspace): Workspace {
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> stepNewViewerClosesForms(w, "endReveal", \result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "endReveal", \result)
  //@ ensures (inv(w) && canEndReveal(w)) ==> stepRevealFollowsAGrant(w, "endReveal", \result)
  return { ...w, reveal: ({ ...w.reveal, phase: "RevealHidden" } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function canExpireReveal(w: Workspace): boolean {
  return w.reveal.phase === "RevealGranted";
}

/** Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function expireReveal(w: Workspace): Workspace {
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysAdminHoldsEveryRole(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysSimulatedWorldShowsNoRealData(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysReleaseWasReleasable(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysHiddenMinorTextIsNeverReleased(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysCaseActionNeedsAnActingSafetyViewer(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysBanNeedsTheService(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysASentReportDecisionIsAllowed(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysReportDecisionNeedsANote(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysSavingNeedsTheSwitch(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysConfigNeedsTheAnalystRole(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysSavedSwitchWasShown(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysAuditLogNeedsAnAdmin(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysTrayWorkIsSimulated(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysWorldMenuIsSimulated(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysRevealHasAReasonAndALimit(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> alwaysRevealLengthIsAChoice(\result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> stepNewViewerClosesForms(w, "expireReveal", \result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> stepSwitchChangesOnlyAfterSaving(w, "expireReveal", \result)
  //@ ensures (inv(w) && canExpireReveal(w)) ==> stepRevealFollowsAGrant(w, "expireReveal", \result)
  return { ...w, reveal: ({ ...w.reveal, phase: "RevealHidden" } as RevealForm) };
}

/** Story: Reveal one member's private data with a logged reason / A reveal ends early on request or when its time passes (spec/consoleWorkspace.md) @throws {never} */
//@ pure
export function sometimesRevealGranted(w: Workspace): boolean {
  return w.reveal.phase === "RevealGranted";
}

function adapter_field_consoleWorkspace(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Workspace, event: Event): boolean {
  if (event.type === "receiveViewer") return true;
  if (event.type === "receiveHeldText") return canReceiveHeldText(current);
  if (event.type === "typeHeldReason") return canTypeHeldReason(current);
  if (event.type === "loadHeldPhoto") return canLoadHeldPhoto(current);
  if (event.type === "markPhotoReviewed") return canMarkPhotoReviewed(current);
  if (event.type === "decideHeld") return canDecideHeld(current, event.choice);
  if (event.type === "receiveHeldAnswer") return canReceiveHeldAnswer(current);
  if (event.type === "receiveCase") return canReceiveCase(current);
  if (event.type === "toggleCaseRow") return canToggleCaseRow(current);
  if (event.type === "actOnCase") return canActOnCase(current, event.caseStep);
  if (event.type === "receiveCaseAnswer") return canReceiveCaseAnswer(current);
  if (event.type === "receiveReport") return canReceiveReport(current);
  if (event.type === "typeReportNote") return canTypeReportNote(current);
  if (event.type === "actOnReport") return canActOnReport(current, event.reportStep);
  if (event.type === "receiveReportAnswer") return canReceiveReportAnswer(current);
  if (event.type === "chooseRequestSegment") return true;
  if (event.type === "receiveConfig") return canReceiveConfig(current);
  if (event.type === "pressMatchingSwitch") return canPressMatchingSwitch(current);
  if (event.type === "endConfirmation") return canEndConfirmation(current);
  if (event.type === "confirmMatchingSwitch") return canConfirmMatchingSwitch(current);
  if (event.type === "receiveSwitchAnswer") return canReceiveSwitchAnswer(current);
  if (event.type === "loadAudit") return canLoadAudit(current);
  if (event.type === "receiveAudit") return canReceiveAudit(current);
  if (event.type === "submitProposal") return canSubmitProposal(current, event.pickCount, event.minorPicked, event.sparksLeft, event.gameOver);
  if (event.type === "receiveProposalAnswer") return canReceiveProposalAnswer(current);
  if (event.type === "openWorldMenu") return canOpenWorldMenu(current);
  if (event.type === "closeWorldMenu") return canCloseWorldMenu(current);
  if (event.type === "sendWorldEvent") return canSendWorldEvent(current, event.worldEvent);
  if (event.type === "startReveal") return canStartReveal(current);
  if (event.type === "typeRevealReason") return canTypeRevealReason(current);
  if (event.type === "chooseRevealMinutes") return canChooseRevealMinutes(current, event.minutes);
  if (event.type === "cancelReveal") return canCancelReveal(current);
  if (event.type === "submitReveal") return canSubmitReveal(current);
  if (event.type === "receiveRevealAnswer") return canReceiveRevealAnswer(current);
  if (event.type === "endReveal") return canEndReveal(current);
  if (event.type === "expireReveal") return canExpireReveal(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Workspace, event: Event): Workspace {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "receiveViewer") return receiveViewer(current, event.viewMode, event.safetyRole, event.adminRole, event.analystRole, event.simRoleHeld, event.globalPiiShown);
  if (event.type === "receiveHeldText") return canReceiveHeldText(current) ? receiveHeldText(current, event.photoItem, event.minorItem) : current;
  if (event.type === "typeHeldReason") return canTypeHeldReason(current) ? typeHeldReason(current, event.reasonChars) : current;
  if (event.type === "loadHeldPhoto") return canLoadHeldPhoto(current) ? loadHeldPhoto(current, event.loaded) : current;
  if (event.type === "markPhotoReviewed") return canMarkPhotoReviewed(current) ? markPhotoReviewed(current, event.reviewed) : current;
  if (event.type === "decideHeld") return canDecideHeld(current, event.choice) ? decideHeld(current, event.choice) : current;
  if (event.type === "receiveHeldAnswer") return canReceiveHeldAnswer(current) ? receiveHeldAnswer(current, event.accepted) : current;
  if (event.type === "receiveCase") return canReceiveCase(current) ? receiveCase(current, event.heldCase) : current;
  if (event.type === "toggleCaseRow") return canToggleCaseRow(current) ? toggleCaseRow(current) : current;
  if (event.type === "actOnCase") return canActOnCase(current, event.caseStep) ? actOnCase(current, event.caseStep) : current;
  if (event.type === "receiveCaseAnswer") return canReceiveCaseAnswer(current) ? receiveCaseAnswer(current, event.accepted) : current;
  if (event.type === "receiveReport") return canReceiveReport(current) ? receiveReport(current, event.minorKind) : current;
  if (event.type === "typeReportNote") return canTypeReportNote(current) ? typeReportNote(current, event.noteChars) : current;
  if (event.type === "actOnReport") return canActOnReport(current, event.reportStep) ? actOnReport(current, event.reportStep) : current;
  if (event.type === "receiveReportAnswer") return canReceiveReportAnswer(current) ? receiveReportAnswer(current, event.accepted) : current;
  if (event.type === "chooseRequestSegment") return chooseRequestSegment(current, event.segment);
  if (event.type === "receiveConfig") return canReceiveConfig(current) ? receiveConfig(current, event.matchingEnabled, event.locked, event.canChange) : current;
  if (event.type === "pressMatchingSwitch") return canPressMatchingSwitch(current) ? pressMatchingSwitch(current) : current;
  if (event.type === "endConfirmation") return canEndConfirmation(current) ? endConfirmation(current) : current;
  if (event.type === "confirmMatchingSwitch") return canConfirmMatchingSwitch(current) ? confirmMatchingSwitch(current) : current;
  if (event.type === "receiveSwitchAnswer") return canReceiveSwitchAnswer(current) ? receiveSwitchAnswer(current, event.accepted) : current;
  if (event.type === "loadAudit") return canLoadAudit(current) ? loadAudit(current) : current;
  if (event.type === "receiveAudit") return canReceiveAudit(current) ? receiveAudit(current, event.loaded) : current;
  if (event.type === "submitProposal") return canSubmitProposal(current, event.pickCount, event.minorPicked, event.sparksLeft, event.gameOver) ? submitProposal(current, event.pickCount, event.minorPicked, event.sparksLeft, event.gameOver) : current;
  if (event.type === "receiveProposalAnswer") return canReceiveProposalAnswer(current) ? receiveProposalAnswer(current, event.accepted) : current;
  if (event.type === "openWorldMenu") return canOpenWorldMenu(current) ? openWorldMenu(current) : current;
  if (event.type === "closeWorldMenu") return canCloseWorldMenu(current) ? closeWorldMenu(current) : current;
  if (event.type === "sendWorldEvent") return canSendWorldEvent(current, event.worldEvent) ? sendWorldEvent(current, event.worldEvent) : current;
  if (event.type === "startReveal") return canStartReveal(current) ? startReveal(current) : current;
  if (event.type === "typeRevealReason") return canTypeRevealReason(current) ? typeRevealReason(current, event.reasonChars) : current;
  if (event.type === "chooseRevealMinutes") return canChooseRevealMinutes(current, event.minutes) ? chooseRevealMinutes(current, event.minutes) : current;
  if (event.type === "cancelReveal") return canCancelReveal(current) ? cancelReveal(current) : current;
  if (event.type === "submitReveal") return canSubmitReveal(current) ? submitReveal(current) : current;
  if (event.type === "receiveRevealAnswer") return canReceiveRevealAnswer(current) ? receiveRevealAnswer(current, event.granted) : current;
  if (event.type === "endReveal") return canEndReveal(current) ? endReveal(current) : current;
  if (event.type === "expireReveal") return canExpireReveal(current) ? expireReveal(current) : current;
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
    if (type === "receiveViewer") { const r0 = Object.hasOwn(raw, "viewMode") ? raw["viewMode"] : undefined; const p0 = (r0 === "SimulatedWorld" || r0 === "RealWithService" || r0 === "RealWithoutService") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "safetyRole") ? raw["safetyRole"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "adminRole") ? raw["adminRole"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "analystRole") ? raw["analystRole"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "simRoleHeld") ? raw["simRoleHeld"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; const r5 = Object.hasOwn(raw, "globalPiiShown") ? raw["globalPiiShown"] : undefined; const p5 = typeof r5 === "boolean" ? r5 : undefined; if (p5 === undefined) return undefined; return { type: "receiveViewer", viewMode: p0, safetyRole: p1, adminRole: p2, analystRole: p3, simRoleHeld: p4, globalPiiShown: p5 }; }
    if (type === "receiveHeldText") { const r0 = Object.hasOwn(raw, "photoItem") ? raw["photoItem"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "minorItem") ? raw["minorItem"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "receiveHeldText", photoItem: p0, minorItem: p1 }; }
    if (type === "typeHeldReason") { const r0 = Object.hasOwn(raw, "reasonChars") ? raw["reasonChars"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "typeHeldReason", reasonChars: p0 }; }
    if (type === "loadHeldPhoto") { const r0 = Object.hasOwn(raw, "loaded") ? raw["loaded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "loadHeldPhoto", loaded: p0 }; }
    if (type === "markPhotoReviewed") { const r0 = Object.hasOwn(raw, "reviewed") ? raw["reviewed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "markPhotoReviewed", reviewed: p0 }; }
    if (type === "decideHeld") { const r0 = Object.hasOwn(raw, "choice") ? raw["choice"] : undefined; const p0 = (r0 === "ReleaseHeld" || r0 === "RejectHeld") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "decideHeld", choice: p0 }; }
    if (type === "receiveHeldAnswer") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveHeldAnswer", accepted: p0 }; }
    if (type === "receiveCase") { const r0 = Object.hasOwn(raw, "heldCase") ? raw["heldCase"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveCase", heldCase: p0 }; }
    if (type === "toggleCaseRow") return { type: "toggleCaseRow" };
    if (type === "actOnCase") { const r0 = Object.hasOwn(raw, "caseStep") ? raw["caseStep"] : undefined; const p0 = (r0 === "LiftStep" || r0 === "CloseStep") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "actOnCase", caseStep: p0 }; }
    if (type === "receiveCaseAnswer") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveCaseAnswer", accepted: p0 }; }
    if (type === "receiveReport") { const r0 = Object.hasOwn(raw, "minorKind") ? raw["minorKind"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveReport", minorKind: p0 }; }
    if (type === "typeReportNote") { const r0 = Object.hasOwn(raw, "noteChars") ? raw["noteChars"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "typeReportNote", noteChars: p0 }; }
    if (type === "actOnReport") { const r0 = Object.hasOwn(raw, "reportStep") ? raw["reportStep"] : undefined; const p0 = (r0 === "HoldPersonStep" || r0 === "BanPhoneStep" || r0 === "BanPersonStep" || r0 === "DismissStep" || r0 === "ClearMinorStep") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "actOnReport", reportStep: p0 }; }
    if (type === "receiveReportAnswer") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveReportAnswer", accepted: p0 }; }
    if (type === "chooseRequestSegment") { const r0 = Object.hasOwn(raw, "segment") ? raw["segment"] : undefined; const p0 = (r0 === "OpenSegment" || r0 === "FulfilledSegment" || r0 === "NoneSegment" || r0 === "AnsweredSegment" || r0 === "AllSegment") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "chooseRequestSegment", segment: p0 }; }
    if (type === "receiveConfig") { const r0 = Object.hasOwn(raw, "matchingEnabled") ? raw["matchingEnabled"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "locked") ? raw["locked"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "canChange") ? raw["canChange"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "receiveConfig", matchingEnabled: p0, locked: p1, canChange: p2 }; }
    if (type === "pressMatchingSwitch") return { type: "pressMatchingSwitch" };
    if (type === "endConfirmation") return { type: "endConfirmation" };
    if (type === "confirmMatchingSwitch") return { type: "confirmMatchingSwitch" };
    if (type === "receiveSwitchAnswer") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveSwitchAnswer", accepted: p0 }; }
    if (type === "loadAudit") return { type: "loadAudit" };
    if (type === "receiveAudit") { const r0 = Object.hasOwn(raw, "loaded") ? raw["loaded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveAudit", loaded: p0 }; }
    if (type === "submitProposal") { const r0 = Object.hasOwn(raw, "pickCount") ? raw["pickCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "minorPicked") ? raw["minorPicked"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "sparksLeft") ? raw["sparksLeft"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "gameOver") ? raw["gameOver"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "submitProposal", pickCount: p0, minorPicked: p1, sparksLeft: p2, gameOver: p3 }; }
    if (type === "receiveProposalAnswer") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveProposalAnswer", accepted: p0 }; }
    if (type === "openWorldMenu") return { type: "openWorldMenu" };
    if (type === "closeWorldMenu") return { type: "closeWorldMenu" };
    if (type === "sendWorldEvent") { const r0 = Object.hasOwn(raw, "worldEvent") ? raw["worldEvent"] : undefined; const p0 = (r0 === "GoSilent" || r0 === "ForceFlake" || r0 === "TextStop") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "sendWorldEvent", worldEvent: p0 }; }
    if (type === "startReveal") return { type: "startReveal" };
    if (type === "typeRevealReason") { const r0 = Object.hasOwn(raw, "reasonChars") ? raw["reasonChars"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "typeRevealReason", reasonChars: p0 }; }
    if (type === "chooseRevealMinutes") { const r0 = Object.hasOwn(raw, "minutes") ? raw["minutes"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "chooseRevealMinutes", minutes: p0 }; }
    if (type === "cancelReveal") return { type: "cancelReveal" };
    if (type === "submitReveal") return { type: "submitReveal" };
    if (type === "receiveRevealAnswer") { const r0 = Object.hasOwn(raw, "granted") ? raw["granted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveRevealAnswer", granted: p0 }; }
    if (type === "endReveal") return { type: "endReveal" };
    if (type === "expireReveal") return { type: "expireReveal" };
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
export function parseState(x: unknown): Workspace | undefined {
  try {
    const parse_StaffView = (v: unknown): StaffView | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 6) return undefined; const f0_r0 = adapter_field_consoleWorkspace(o0, "mode"); const f0_v0 = (f0_r0 === "SimulatedWorld" || f0_r0 === "RealWithService" || f0_r0 === "RealWithoutService") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleWorkspace(o0, "safety"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consoleWorkspace(o0, "admin"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consoleWorkspace(o0, "analyst"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consoleWorkspace(o0, "simRole"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_consoleWorkspace(o0, "globalPii"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; return { mode: f0_v0, safety: f0_v1, admin: f0_v2, analyst: f0_v3, simRole: f0_v4, globalPii: f0_v5 }; };
    const parse_HeldRow = (v: unknown): HeldRow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_consoleWorkspace(o0, "status"); const f0_v0 = (f0_r0 === "HeldEmpty" || f0_r0 === "HeldWaiting" || f0_r0 === "HeldSending" || f0_r0 === "HeldReleased" || f0_r0 === "HeldRejected") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleWorkspace(o0, "choice"); const f0_v1 = (f0_r1 === "ReleaseHeld" || f0_r1 === "RejectHeld") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consoleWorkspace(o0, "photo"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consoleWorkspace(o0, "minorHidden"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consoleWorkspace(o0, "reasonReady"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_consoleWorkspace(o0, "photoLoaded"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_consoleWorkspace(o0, "photoReviewed"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { status: f0_v0, choice: f0_v1, photo: f0_v2, minorHidden: f0_v3, reasonReady: f0_v4, photoLoaded: f0_v5, photoReviewed: f0_v6 }; };
    const parse_CaseRow = (v: unknown): CaseRow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_consoleWorkspace(o0, "status"); const f0_v0 = (f0_r0 === "CaseRowEmpty" || f0_r0 === "CaseRowOpen" || f0_r0 === "CaseRowClosed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleWorkspace(o0, "onHold"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consoleWorkspace(o0, "expanded"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consoleWorkspace(o0, "caseSending"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consoleWorkspace(o0, "caseStep"); const f0_v4 = (f0_r4 === "LiftStep" || f0_r4 === "CloseStep") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { status: f0_v0, onHold: f0_v1, expanded: f0_v2, caseSending: f0_v3, caseStep: f0_v4 }; };
    const parse_ReportRow = (v: unknown): ReportRow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 6) return undefined; const f0_r0 = adapter_field_consoleWorkspace(o0, "present"); const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleWorkspace(o0, "status"); const f0_v1 = (f0_r1 === "ReportOpen" || f0_r1 === "ReportHeld" || f0_r1 === "ReportBanned" || f0_r1 === "ReportDismissed") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consoleWorkspace(o0, "minorReport"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consoleWorkspace(o0, "noteReady"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consoleWorkspace(o0, "reportSending"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_consoleWorkspace(o0, "reportStep"); const f0_v5 = (f0_r5 === "HoldPersonStep" || f0_r5 === "BanPhoneStep" || f0_r5 === "BanPersonStep" || f0_r5 === "DismissStep" || f0_r5 === "ClearMinorStep") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; return { present: f0_v0, status: f0_v1, minorReport: f0_v2, noteReady: f0_v3, reportSending: f0_v4, reportStep: f0_v5 }; };
    const parse_ConfigEditor = (v: unknown): ConfigEditor | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_consoleWorkspace(o0, "phase"); const f0_v0 = (f0_r0 === "ConfigLoading" || f0_r0 === "ConfigShown" || f0_r0 === "ConfigConfirming" || f0_r0 === "ConfigSaving" || f0_r0 === "ConfigFailed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleWorkspace(o0, "matchingOn"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consoleWorkspace(o0, "packLocked"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consoleWorkspace(o0, "changeable"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consoleWorkspace(o0, "saved"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { phase: f0_v0, matchingOn: f0_v1, packLocked: f0_v2, changeable: f0_v3, saved: f0_v4 }; };
    const parse_RevealForm = (v: unknown): RevealForm | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_consoleWorkspace(o0, "phase"); const f0_v0 = (f0_r0 === "RevealHidden" || f0_r0 === "RevealDrafting" || f0_r0 === "RevealSending" || f0_r0 === "RevealGranted") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleWorkspace(o0, "reasonReady"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consoleWorkspace(o0, "minutes"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, reasonReady: f0_v1, minutes: f0_v2 }; };
    const parse_Workspace = (v: unknown): Workspace | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 11) return undefined; const f0_r0 = adapter_field_consoleWorkspace(o0, "staff"); const f0_v0 = parse_StaffView(f0_r0); if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleWorkspace(o0, "held"); const f0_v1 = parse_HeldRow(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consoleWorkspace(o0, "caseRow"); const f0_v2 = parse_CaseRow(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consoleWorkspace(o0, "report"); const f0_v3 = parse_ReportRow(f0_r3); if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consoleWorkspace(o0, "requestSegment"); const f0_v4 = (f0_r4 === "OpenSegment" || f0_r4 === "FulfilledSegment" || f0_r4 === "NoneSegment" || f0_r4 === "AnsweredSegment" || f0_r4 === "AllSegment") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_consoleWorkspace(o0, "config"); const f0_v5 = parse_ConfigEditor(f0_r5); if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_consoleWorkspace(o0, "audit"); const f0_v6 = (f0_r6 === "AuditClosed" || f0_r6 === "AuditLoading" || f0_r6 === "AuditShown" || f0_r6 === "AuditFailed") ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_consoleWorkspace(o0, "tray"); const f0_v7 = (f0_r7 === "TrayIdle" || f0_r7 === "TraySending" || f0_r7 === "TrayProposed") ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = adapter_field_consoleWorkspace(o0, "worldMenuOpen"); const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = adapter_field_consoleWorkspace(o0, "worldEventSent"); const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = adapter_field_consoleWorkspace(o0, "reveal"); const f0_v10 = parse_RevealForm(f0_r10); if (f0_v10 === undefined) return undefined; return { staff: f0_v0, held: f0_v1, caseRow: f0_v2, report: f0_v3, requestSegment: f0_v4, config: f0_v5, audit: f0_v6, tray: f0_v7, worldMenuOpen: f0_v8, worldEventSent: f0_v9, reveal: f0_v10 }; };
    const parsed: Workspace | undefined = parse_Workspace(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Workspace {
  //@ ensures inv(\result)
  return initial;
}
