// GENERATED from spec/consolePanels.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type WorkMode as consoleWorkspace_WorkMode, type StaffView as consoleWorkspace_StaffView, type HeldStatus as consoleWorkspace_HeldStatus, type HeldChoice as consoleWorkspace_HeldChoice, type HeldRow as consoleWorkspace_HeldRow, type CaseRowStatus as consoleWorkspace_CaseRowStatus, type CaseStep as consoleWorkspace_CaseStep, type CaseRow as consoleWorkspace_CaseRow, type ReportStep as consoleWorkspace_ReportStep, type ReportRow as consoleWorkspace_ReportRow, type RequestSegment as consoleWorkspace_RequestSegment, type ConfigPhase as consoleWorkspace_ConfigPhase, type ConfigEditor as consoleWorkspace_ConfigEditor, type AuditPhase as consoleWorkspace_AuditPhase, type TrayPhase as consoleWorkspace_TrayPhase, type RevealPhase as consoleWorkspace_RevealPhase, type RevealForm as consoleWorkspace_RevealForm, type Workspace as consoleWorkspace_Workspace, type WorkPanel as consoleWorkspace_WorkPanel, type PanelAnswer as consoleWorkspace_PanelAnswer, type PanelView as consoleWorkspace_PanelView, type RequestOutcome as consoleWorkspace_RequestOutcome, type ConfigControl as consoleWorkspace_ConfigControl, type WorldEvent as consoleWorkspace_WorldEvent, minReasonChars as consoleWorkspace_minReasonChars, maxRevealMinutes as consoleWorkspace_maxRevealMinutes, initial as consoleWorkspace_initial, receiveViewer as consoleWorkspace_receiveViewer, staffActs as consoleWorkspace_staffActs, alwaysAdminHoldsEveryRole as consoleWorkspace_alwaysAdminHoldsEveryRole, alwaysSimulatedWorldShowsNoRealData as consoleWorkspace_alwaysSimulatedWorldShowsNoRealData, stepNewViewerClosesForms as consoleWorkspace_stepNewViewerClosesForms, panelView as consoleWorkspace_panelView, lawRefusedPanelShowsNoRows as consoleWorkspace_lawRefusedPanelShowsNoRows, lawRowsNeedAnAnswer as consoleWorkspace_lawRowsNeedAnAnswer, panelAllowed as consoleWorkspace_panelAllowed, lawAuditLogIsAdminOnly as consoleWorkspace_lawAuditLogIsAdminOnly, lawGatheringPanelNeedsARealAdmin as consoleWorkspace_lawGatheringPanelNeedsARealAdmin, canReceiveHeldText as consoleWorkspace_canReceiveHeldText, receiveHeldText as consoleWorkspace_receiveHeldText, canTypeHeldReason as consoleWorkspace_canTypeHeldReason, typeHeldReason as consoleWorkspace_typeHeldReason, canLoadHeldPhoto as consoleWorkspace_canLoadHeldPhoto, loadHeldPhoto as consoleWorkspace_loadHeldPhoto, canMarkPhotoReviewed as consoleWorkspace_canMarkPhotoReviewed, markPhotoReviewed as consoleWorkspace_markPhotoReviewed, heldReleasable as consoleWorkspace_heldReleasable, canDecideHeld as consoleWorkspace_canDecideHeld, decideHeld as consoleWorkspace_decideHeld, canReceiveHeldAnswer as consoleWorkspace_canReceiveHeldAnswer, receiveHeldAnswer as consoleWorkspace_receiveHeldAnswer, alwaysReleaseWasReleasable as consoleWorkspace_alwaysReleaseWasReleasable, alwaysHiddenMinorTextIsNeverReleased as consoleWorkspace_alwaysHiddenMinorTextIsNeverReleased, sometimesHeldTextReleased as consoleWorkspace_sometimesHeldTextReleased, sometimesHeldPhotoReleased as consoleWorkspace_sometimesHeldPhotoReleased, sometimesHeldTextRejected as consoleWorkspace_sometimesHeldTextRejected, canReceiveCase as consoleWorkspace_canReceiveCase, receiveCase as consoleWorkspace_receiveCase, canToggleCaseRow as consoleWorkspace_canToggleCaseRow, toggleCaseRow as consoleWorkspace_toggleCaseRow, canActOnCase as consoleWorkspace_canActOnCase, actOnCase as consoleWorkspace_actOnCase, canReceiveCaseAnswer as consoleWorkspace_canReceiveCaseAnswer, receiveCaseAnswer as consoleWorkspace_receiveCaseAnswer, alwaysCaseActionNeedsAnActingSafetyViewer as consoleWorkspace_alwaysCaseActionNeedsAnActingSafetyViewer, sometimesCaseClosed as consoleWorkspace_sometimesCaseClosed, sometimesHoldLifted as consoleWorkspace_sometimesHoldLifted, reportStepAllowed as consoleWorkspace_reportStepAllowed, reportDecision as consoleWorkspace_reportDecision, reportOutcome as consoleWorkspace_reportOutcome, canReceiveReport as consoleWorkspace_canReceiveReport, receiveReport as consoleWorkspace_receiveReport, reportOpen as consoleWorkspace_reportOpen, canTypeReportNote as consoleWorkspace_canTypeReportNote, typeReportNote as consoleWorkspace_typeReportNote, canActOnReport as consoleWorkspace_canActOnReport, actOnReport as consoleWorkspace_actOnReport, canReceiveReportAnswer as consoleWorkspace_canReceiveReportAnswer, receiveReportAnswer as consoleWorkspace_receiveReportAnswer, alwaysBanNeedsTheService as consoleWorkspace_alwaysBanNeedsTheService, alwaysASentReportDecisionIsAllowed as consoleWorkspace_alwaysASentReportDecisionIsAllowed, alwaysReportDecisionNeedsANote as consoleWorkspace_alwaysReportDecisionNeedsANote, lawClearMinorNeedsAMinorReport as consoleWorkspace_lawClearMinorNeedsAMinorReport, lawReadOnlyDataTakesNoReportDecision as consoleWorkspace_lawReadOnlyDataTakesNoReportDecision, lawEveryReportStepLeavesTheOpenStatus as consoleWorkspace_lawEveryReportStepLeavesTheOpenStatus, sometimesReportBanned as consoleWorkspace_sometimesReportBanned, sometimesReportHeld as consoleWorkspace_sometimesReportHeld, sometimesReportDismissed as consoleWorkspace_sometimesReportDismissed, requestShown as consoleWorkspace_requestShown, chooseRequestSegment as consoleWorkspace_chooseRequestSegment, lawEveryOutcomeHasASegment as consoleWorkspace_lawEveryOutcomeHasASegment, lawAllShowsEveryOutcome as consoleWorkspace_lawAllShowsEveryOutcome, sometimesAllRequests as consoleWorkspace_sometimesAllRequests, configControl as consoleWorkspace_configControl, switchShown as consoleWorkspace_switchShown, canReceiveConfig as consoleWorkspace_canReceiveConfig, receiveConfig as consoleWorkspace_receiveConfig, lawOnlyAdminsGetTheSwitch as consoleWorkspace_lawOnlyAdminsGetTheSwitch, canPressMatchingSwitch as consoleWorkspace_canPressMatchingSwitch, pressMatchingSwitch as consoleWorkspace_pressMatchingSwitch, canEndConfirmation as consoleWorkspace_canEndConfirmation, endConfirmation as consoleWorkspace_endConfirmation, canConfirmMatchingSwitch as consoleWorkspace_canConfirmMatchingSwitch, confirmMatchingSwitch as consoleWorkspace_confirmMatchingSwitch, canReceiveSwitchAnswer as consoleWorkspace_canReceiveSwitchAnswer, receiveSwitchAnswer as consoleWorkspace_receiveSwitchAnswer, alwaysSavingNeedsTheSwitch as consoleWorkspace_alwaysSavingNeedsTheSwitch, alwaysConfigNeedsTheAnalystRole as consoleWorkspace_alwaysConfigNeedsTheAnalystRole, stepSwitchChangesOnlyAfterSaving as consoleWorkspace_stepSwitchChangesOnlyAfterSaving, alwaysSavedSwitchWasShown as consoleWorkspace_alwaysSavedSwitchWasShown, sometimesSwitchSaved as consoleWorkspace_sometimesSwitchSaved, sometimesSwitchRefused as consoleWorkspace_sometimesSwitchRefused, canLoadAudit as consoleWorkspace_canLoadAudit, loadAudit as consoleWorkspace_loadAudit, canReceiveAudit as consoleWorkspace_canReceiveAudit, receiveAudit as consoleWorkspace_receiveAudit, alwaysAuditLogNeedsAnAdmin as consoleWorkspace_alwaysAuditLogNeedsAnAdmin, sometimesAuditShown as consoleWorkspace_sometimesAuditShown, minProposalPicks as consoleWorkspace_minProposalPicks, proposalFormShown as consoleWorkspace_proposalFormShown, groupProposal as consoleWorkspace_groupProposal, proposeAllowed as consoleWorkspace_proposeAllowed, lawProposalNeedsTheForm as consoleWorkspace_lawProposalNeedsTheForm, lawAGroupShowsTheForm as consoleWorkspace_lawAGroupShowsTheForm, trayShown as consoleWorkspace_trayShown, canSubmitProposal as consoleWorkspace_canSubmitProposal, submitProposal as consoleWorkspace_submitProposal, canReceiveProposalAnswer as consoleWorkspace_canReceiveProposalAnswer, receiveProposalAnswer as consoleWorkspace_receiveProposalAnswer, lawMinorsAreNeverProposed as consoleWorkspace_lawMinorsAreNeverProposed, alwaysTrayWorkIsSimulated as consoleWorkspace_alwaysTrayWorkIsSimulated, sometimesProposed as consoleWorkspace_sometimesProposed, worldMenuShown as consoleWorkspace_worldMenuShown, canOpenWorldMenu as consoleWorkspace_canOpenWorldMenu, openWorldMenu as consoleWorkspace_openWorldMenu, canCloseWorldMenu as consoleWorkspace_canCloseWorldMenu, closeWorldMenu as consoleWorkspace_closeWorldMenu, canSendWorldEvent as consoleWorkspace_canSendWorldEvent, sendWorldEvent as consoleWorkspace_sendWorldEvent, alwaysWorldMenuIsSimulated as consoleWorkspace_alwaysWorldMenuIsSimulated, sometimesWorldEventSent as consoleWorkspace_sometimesWorldEventSent, revealOffered as consoleWorkspace_revealOffered, canStartReveal as consoleWorkspace_canStartReveal, startReveal as consoleWorkspace_startReveal, canTypeRevealReason as consoleWorkspace_canTypeRevealReason, typeRevealReason as consoleWorkspace_typeRevealReason, revealMinuteChoices as consoleWorkspace_revealMinuteChoices, canChooseRevealMinutes as consoleWorkspace_canChooseRevealMinutes, chooseRevealMinutes as consoleWorkspace_chooseRevealMinutes, canCancelReveal as consoleWorkspace_canCancelReveal, cancelReveal as consoleWorkspace_cancelReveal, canSubmitReveal as consoleWorkspace_canSubmitReveal, submitReveal as consoleWorkspace_submitReveal, canReceiveRevealAnswer as consoleWorkspace_canReceiveRevealAnswer, receiveRevealAnswer as consoleWorkspace_receiveRevealAnswer, alwaysRevealHasAReasonAndALimit as consoleWorkspace_alwaysRevealHasAReasonAndALimit, alwaysRevealLengthIsAChoice as consoleWorkspace_alwaysRevealLengthIsAChoice, stepRevealFollowsAGrant as consoleWorkspace_stepRevealFollowsAGrant, canEndReveal as consoleWorkspace_canEndReveal, endReveal as consoleWorkspace_endReveal, canExpireReveal as consoleWorkspace_canExpireReveal, expireReveal as consoleWorkspace_expireReveal, sometimesRevealGranted as consoleWorkspace_sometimesRevealGranted } from "./consoleWorkspace.ts";
import { type AgeSide as friendIntroAge_AgeSide } from "./friendIntroAge.ts";
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings } from "./memberAge.ts";
import { type CasePhase as safetyCase_CasePhase, type SafetyCase as safetyCase_SafetyCase, type StaffActionResult as safetyCase_StaffActionResult, type ReportPhase as safetyCase_ReportPhase, type ReportDecision as safetyCase_ReportDecision, type SharedReportRoute as safetyCase_SharedReportRoute } from "./safetyCase.ts";

/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export type PanelMode = "SimulatedPanels" | "RealActing" | "RealReadOnly";
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export interface PanelStaff { mode: PanelMode; analyst: boolean; admin: boolean; simRole: boolean; realOnlyServer: boolean }
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export type LabPhase = "LabWaiting" | "LabOff" | "LabReady" | "LabStarting" | "LabStartRefused";
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export interface LabState { phase: LabPhase; runCount: number; activeRuns: boolean }
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export type DiffPhase = "NoDiff" | "DiffLoading" | "DiffShown" | "DiffFailed";
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export interface RunCompare { runTotal: number; comparing: boolean; picked: number; diff: DiffPhase }
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export type FeedSegment = "AllEvents" | "PeopleEvents" | "SafetyEvents" | "SystemEvents" | "MineEvents";
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export interface GamePanel { present: boolean; over: boolean; levelPlaying: boolean; resetSent: boolean; levelChecked: boolean }
/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export interface ConsolePanels { staff: PanelStaff; lab: LabState; runs: RunCompare; feedSegment: FeedSegment; game: GamePanel }
/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) */
export type LabBody = "LabOffView" | "LabEmptyView" | "LabRunsView";
/** Story: Run simulation experiments in the lab / A lab result marks each safety count (spec/consolePanels.md) */
export type CountMark = "CountUnknown" | "CountZero" | "CountAlarm";
/** Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference (spec/consolePanels.md) */
export type RunsView = "NoRunsView" | "RunDetailView" | "PickTwoView" | "DiffLoadingView" | "DiffShownView" | "DiffFailedView";
/** Story: Read the health numbers of an app / The metrics tab shows truth numbers only in the simulated world, and bias and cost only on real data (spec/consolePanels.md) */
export type MetricsSection = "TruthSection" | "BiasSection" | "CostSection";
/** Story: Read the health numbers of an app / The bias monitor alerts below 0.8 times the outcome of everyone (spec/consolePanels.md) */
export type BiasSummary = "NoGroupBelowNote" | "GroupsBelowAlert";
/** Story: Read the health numbers of an app / A cost budget turns amber at 80 percent and red at 100 percent (spec/consolePanels.md) */
export type BudgetMark = "BudgetOk" | "BudgetNear" | "BudgetOver";
/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) */
export type CountdownMark = "CountdownCalm" | "CountdownNear" | "CountdownUrgent";
/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) */
export type CountdownText = "CountdownOverdue" | "CountdownDueNow" | "CountdownTimeLeft";
/** Story: Read the health numbers of an app / The proactive rate and the inviter share show their targets (spec/consolePanels.md) */
export type ShareMark = "ShareUnknown" | "ShareMet" | "ShareBelow";
/** Story: Follow events in the feed and the pipeline / The feed segments group the event kinds (spec/consolePanels.md) */
export type EventGroup = "JoinGroup" | "PeopleGroup" | "SafetyGroup" | "SystemGroup" | "OtherGroup";
/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) */
export type FeedNote = "PressPlayNote" | "NoEventsInRangeNote" | "NothingMatchesNote";
/** Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network (spec/consolePanels.md) */
export type StateFilter = "AnyState" | "ReviewStates" | "OpenStates" | "MetStates" | "ClosedStates";
/** Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network (spec/consolePanels.md) */
export type PipelineColumn = "ReviewColumn" | "OpenColumn" | "MetColumn" | "ClosedColumn";
/** Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network (spec/consolePanels.md) */
export type LadderView = "NoLadder" | "StubLadderNote" | "ConsentLadder";
/** Story: Play the game tab and its levels / The game tab shows the score of the simulated world (spec/consolePanels.md) */
export type GameView = "NoGameView" | "GamePlayingView" | "GameOverView";

/** One variant per transition in the spec. */
export type Event =
  | { type: "receiveViewer"; viewMode: PanelMode; analystRole: boolean; adminRole: boolean; simRoleHeld: boolean; realOnly: boolean }
  | { type: "receiveLab"; labOn: boolean; runCount: number; activeRuns: boolean }
  | { type: "startLab"; armCount: number; seedCount: number; days: number }
  | { type: "receiveLabStart"; accepted: boolean }
  | { type: "receiveRuns"; runTotal: number }
  | { type: "toggleCompare" }
  | { type: "pickRun"; alreadyPicked: boolean }
  | { type: "receiveDiff"; loaded: boolean }
  | { type: "chooseFeedSegment"; segment: FeedSegment }
  | { type: "receiveGame"; present: boolean; over: boolean; levelPlaying: boolean }
  | { type: "resetWorld"; chooseLevel: boolean }
  | { type: "checkLevel" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/consolePanels.md","transitions":{"receiveViewer":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","receiveLab":"Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off","startLab":"Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request","receiveLabStart":"Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request","receiveRuns":"Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference","toggleCompare":"Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest","pickRun":"Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest","receiveDiff":"Story: Compare two matching runs / The difference loads once two runs are picked","chooseFeedSegment":"Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world","receiveGame":"Story: Play the game tab and its levels / The game tab shows the score of the simulated world","resetWorld":"Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer","checkLevel":"Story: Play the game tab and its levels / A player checks the level that plays"},"guards":{"receiveViewer":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","receiveLab":"Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off","startLab":"Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request","receiveLabStart":"Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request","receiveRuns":"Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference","toggleCompare":"Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest","pickRun":"Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest","receiveDiff":"Story: Compare two matching runs / The difference loads once two runs are picked","chooseFeedSegment":"Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world","receiveGame":"Story: Play the game tab and its levels / The game tab shows the score of the simulated world","resetWorld":"Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer","checkLevel":"Story: Play the game tab and its levels / A player checks the level that plays"},"schemas":{"PanelMode":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","PanelStaff":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","LabPhase":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","LabState":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","DiffPhase":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","RunCompare":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","FeedSegment":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","GamePanel":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","ConsolePanels":"Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again","LabBody":"Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off","CountMark":"Story: Run simulation experiments in the lab / A lab result marks each safety count","RunsView":"Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference","MetricsSection":"Story: Read the health numbers of an app / The metrics tab shows truth numbers only in the simulated world, and bias and cost only on real data","BiasSummary":"Story: Read the health numbers of an app / The bias monitor alerts below 0.8 times the outcome of everyone","BudgetMark":"Story: Read the health numbers of an app / A cost budget turns amber at 80 percent and red at 100 percent","CountdownMark":"Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes","CountdownText":"Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes","ShareMark":"Story: Read the health numbers of an app / The proactive rate and the inviter share show their targets","EventGroup":"Story: Follow events in the feed and the pipeline / The feed segments group the event kinds","FeedNote":"Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world","StateFilter":"Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network","PipelineColumn":"Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network","LadderView":"Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network","GameView":"Story: Play the game tab and its levels / The game tab shows the score of the simulated world"}};

/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) */
export const initial: ConsolePanels = { staff: ({ mode: "RealReadOnly", analyst: false, admin: false, simRole: false, realOnlyServer: false } as PanelStaff), lab: ({ phase: "LabWaiting", runCount: 0, activeRuns: false } as LabState), runs: ({ runTotal: 0, comparing: false, picked: 0, diff: "NoDiff" } as RunCompare), feedSegment: "AllEvents", game: ({ present: false, over: false, levelPlaying: false, resetSent: false, levelChecked: false } as GamePanel) };
/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) */
export const maxLabArms: number = 3;
/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) */
export const maxLabSeeds: number = 5;
/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) */
export const maxLabDays: number = 60;
/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) */
export const maxRunPicks: number = 2;
/** Story: Read the health numbers of an app / The bias monitor alerts below 0.8 times the outcome of everyone (spec/consolePanels.md) */
export const biasAlertBelow: number = 80;
/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) */
export const countdownNearWithinMs: number = 3600000;
/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) */
export const countdownUrgentWithinMs: number = 600000;
/** Story: Read the health numbers of an app / The proactive rate and the inviter share show their targets (spec/consolePanels.md) */
export const maxProactiveHundredths: number = 200;
/** Story: Read the health numbers of an app / The proactive rate and the inviter share show their targets (spec/consolePanels.md) */
export const inviterTargetPercent: number = 30;
/** Story: Read the health numbers of an app / Confirmed proactive delivery contributes to the staff rate (spec/consolePanels.md) */
export const confirmedProactiveDeliveryStatuses: string[] = ["delivered", "read"];
/** Story: Read the health numbers of an app / The simulated interruption proxy keeps each STOP window (spec/consolePanels.md) */
export const interruptionProxyWindowMs: number = exact_consolePanels(72 * 3600000);
/** Story: Follow events in the feed and the pipeline / The feed segments group the event kinds (spec/consolePanels.md) */
export const joinsHiddenFrom: number = 60;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ConsolePanels): boolean {
  return alwaysAdminHoldsAnalystAndSimRole(current) && alwaysRealOnlyServerShowsRealData(current) && alwaysLabNeedsTheAnalystRole(current) && alwaysActiveRunsAreRuns(current) && alwaysRunCountIsNeverNegative(current) && alwaysLabStartIsSimulated(current) && alwaysPicksAreAtMostTwo(current) && alwaysCompareNeedsTwoRuns(current) && alwaysPicksNeedCompare(current) && alwaysDiffNeedsTwoPicks(current) && alwaysMineSegmentIsSimulated(current) && alwaysGameWorkIsSimulated(current) && alwaysResetNeedsAnAdmin(current) && alwaysLevelCheckNeedsALevel(current);
}

/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) @throws {never} */
//@ pure
export function canReceiveViewer(p: ConsolePanels, viewMode: PanelMode, realOnly: boolean): boolean {
  return !(realOnly && viewMode === "SimulatedPanels");
}

/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) @throws {never} */
//@ pure
export function receiveViewer(p: ConsolePanels, viewMode: PanelMode, analystRole: boolean, adminRole: boolean, simRoleHeld: boolean, realOnly: boolean): ConsolePanels {
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canReceiveViewer(p, viewMode, realOnly)) ==> stepNewViewerStartsThePanelsAgain(p, "receiveViewer", \result)
  return { ...initial, staff: ({ mode: viewMode, analyst: analystRole || adminRole, admin: adminRole, simRole: simRoleHeld || adminRole, realOnlyServer: realOnly } as PanelStaff) };
}

/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysAdminHoldsAnalystAndSimRole(p: ConsolePanels): boolean {
  return !p.staff.admin || (p.staff.analyst && p.staff.simRole);
}

/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysRealOnlyServerShowsRealData(p: ConsolePanels): boolean {
  return !p.staff.realOnlyServer || p.staff.mode !== "SimulatedPanels";
}

/** Story: Use the analysis panels only where my mode and role allow / A new viewer or mode starts every analysis panel again (spec/consolePanels.md) @throws {never} */
//@ pure
export function stepNewViewerStartsThePanelsAgain(before: ConsolePanels, via: string, after: ConsolePanels): boolean {
  return !(via === "receiveViewer") || (equal_consolePanels(after.lab, initial.lab) && equal_consolePanels(after.runs, initial.runs) && after.feedSegment === "AllEvents" && equal_consolePanels(after.game, initial.game));
}

/** Story: Use the analysis panels only where my mode and role allow / Panel writes exist only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function panelWritesOffered(staff: PanelStaff): boolean {
  return staff.mode === "SimulatedPanels";
}

/** Story: Use the analysis panels only where my mode and role allow / Panel writes exist only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawRealDataOffersNoPanelWrite(panelStaff: PanelStaff): boolean {
  //@ ensures \result === true
  return !(panelStaff.mode !== "SimulatedPanels") || !panelWritesOffered(panelStaff);
}

/** Story: Use the analysis panels only where my mode and role allow / Panel writes exist only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawRealOnlyServerOffersNoPanelWrite(panelStaff: PanelStaff): boolean {
  //@ ensures \result === true
  return !(panelStaff.realOnlyServer && panelStaff.mode !== "SimulatedPanels") || !panelWritesOffered(panelStaff);
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function labBody(labOn: boolean, runCount: number): LabBody {
  return !labOn ? "LabOffView" : (runCount <= 0 ? "LabEmptyView" : "LabRunsView");
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function labPolls(lab: LabState): boolean {
  return lab.activeRuns || lab.phase === "LabStarting";
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function canReceiveLab(p: ConsolePanels, runCount: number): boolean {
  return p.staff.analyst && p.lab.phase !== "LabStarting" && runCount >= 0;
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function receiveLab(p: ConsolePanels, labOn: boolean, runCount: number, activeRuns: boolean): ConsolePanels {
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canReceiveLab(p, runCount)) ==> stepNewViewerStartsThePanelsAgain(p, "receiveLab", \result)
  return { ...p, lab: ({ phase: labOn ? "LabReady" : "LabOff", runCount: runCount, activeRuns: labOn && activeRuns && runCount > 0 } as LabState) };
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysLabNeedsTheAnalystRole(p: ConsolePanels): boolean {
  return !(p.lab.phase !== "LabWaiting") || p.staff.analyst;
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysActiveRunsAreRuns(p: ConsolePanels): boolean {
  return !p.lab.activeRuns || p.lab.runCount > 0;
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysRunCountIsNeverNegative(p: ConsolePanels): boolean {
  return p.lab.runCount >= 0;
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesLabOff(p: ConsolePanels): boolean {
  return p.lab.phase === "LabOff";
}

/** Story: Run simulation experiments in the lab / The lab shows its runs, or says that it is off (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesLabPolls(p: ConsolePanels): boolean {
  return p.lab.phase === "LabReady" && labPolls(p.lab);
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function labRequestValid(armCount: number, seedCount: number, days: number): boolean {
  return armCount >= 1 && armCount <= maxLabArms && seedCount >= 1 && seedCount <= maxLabSeeds && days >= 1 && days <= maxLabDays;
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function labStartShown(p: ConsolePanels): boolean {
  return p.staff.analyst && panelWritesOffered(p.staff) && (p.lab.phase === "LabReady" || p.lab.phase === "LabStartRefused");
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function canStartLab(p: ConsolePanels, armCount: number, seedCount: number, days: number): boolean {
  return labStartShown(p) && labRequestValid(armCount, seedCount, days);
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function startLab(p: ConsolePanels, armCount: number, seedCount: number, days: number): ConsolePanels {
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canStartLab(p, armCount, seedCount, days)) ==> stepNewViewerStartsThePanelsAgain(p, "startLab", \result)
  return { ...p, lab: ({ ...p.lab, phase: "LabStarting" } as LabState) };
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function canReceiveLabStart(p: ConsolePanels): boolean {
  return p.lab.phase === "LabStarting";
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function receiveLabStart(p: ConsolePanels, accepted: boolean): ConsolePanels {
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canReceiveLabStart(p)) ==> stepNewViewerStartsThePanelsAgain(p, "receiveLabStart", \result)
  return accepted ? ({ ...p, lab: ({ phase: "LabReady", runCount: exact_consolePanels(p.lab.runCount + 1), activeRuns: true } as LabState) } as ConsolePanels) : ({ ...p, lab: ({ ...p.lab, phase: "LabStartRefused" } as LabState) } as ConsolePanels);
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawLabRequestNeedsAnArm(seedCount: number, days: number): boolean {
  //@ ensures \result === true
  return !labRequestValid(0, seedCount, days);
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawLabRequestIsBounded(armCount: number, seedCount: number, days: number): boolean {
  //@ ensures \result === true
  return !labRequestValid(armCount, seedCount, days) || (seedCount <= maxLabSeeds && days <= maxLabDays && armCount <= maxLabArms);
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysLabStartIsSimulated(p: ConsolePanels): boolean {
  return !(p.lab.phase === "LabStarting") || (p.staff.analyst && p.staff.mode === "SimulatedPanels");
}

/** Story: Run simulation experiments in the lab / A lab run starts only in the simulated world with a valid request (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesLabStartRefused(p: ConsolePanels): boolean {
  return p.lab.phase === "LabStartRefused";
}

/** Story: Run simulation experiments in the lab / A lab result marks each safety count (spec/consolePanels.md) @throws {never} */
//@ pure
export function countMark(known: boolean, count: number): CountMark {
  return !known ? "CountUnknown" : (count > 0 ? "CountAlarm" : "CountZero");
}

/** Story: Run simulation experiments in the lab / A lab result marks each safety count (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawEveryKnownPositiveCountIsAnAlarm(count: number): boolean {
  //@ ensures \result === true
  return (countMark(true, count) === "CountAlarm") === count > 0;
}

/** Story: Run simulation experiments in the lab / Stopping the console closes the lab and finishes interrupted runs (spec/consolePanels.md) @throws {never} */
//@ pure
export function labAcceptsWork(stopping: boolean): boolean {
  return !stopping;
}

/** Story: Run simulation experiments in the lab / Stopping the console closes the lab and finishes interrupted runs (spec/consolePanels.md) @throws {never} */
//@ pure
export function labRunInterrupted(status: string): boolean {
  return status === "queued" || status === "running";
}

/** Story: Run simulation experiments in the lab / Stopping the console closes the lab and finishes interrupted runs (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawLabClosesAdmissionOnShutdown(stopping: boolean): boolean {
  //@ ensures \result === true
  return !stopping || !labAcceptsWork(stopping);
}

/** Story: Run simulation experiments in the lab / Stopping the console closes the lab and finishes interrupted runs (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawFinishedLabRunSurvivesShutdown(status: string): boolean {
  //@ ensures \result === true
  return !(status === "done" || status === "failed") || !labRunInterrupted(status);
}

/** Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference (spec/consolePanels.md) @throws {never} */
//@ pure
export function runsView(r: RunCompare): RunsView {
  return r.runTotal <= 0 ? "NoRunsView" : (!r.comparing ? "RunDetailView" : (r.picked < 2 || r.diff === "NoDiff" ? "PickTwoView" : (r.diff === "DiffLoading" ? "DiffLoadingView" : (r.diff === "DiffShown" ? "DiffShownView" : "DiffFailedView"))));
}

/** Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference (spec/consolePanels.md) @throws {never} */
//@ pure
export function canReceiveRuns(p: ConsolePanels, runTotal: number): boolean {
  return runTotal >= 0;
}

/** Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference (spec/consolePanels.md) @throws {never} */
//@ pure
export function receiveRuns(p: ConsolePanels, runTotal: number): ConsolePanels {
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canReceiveRuns(p, runTotal)) ==> stepNewViewerStartsThePanelsAgain(p, "receiveRuns", \result)
  return runTotal < 2 ? ({ ...p, runs: ({ runTotal: runTotal, comparing: false, picked: 0, diff: "NoDiff" } as RunCompare) } as ConsolePanels) : ({ ...p, runs: ({ ...p.runs, runTotal: runTotal } as RunCompare) } as ConsolePanels);
}

/** Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesRunDetail(p: ConsolePanels): boolean {
  return runsView(p.runs) === "RunDetailView";
}

/** Story: Compare two matching runs / The runs tab shows a run, asks for two runs, or shows their difference (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesPickTwo(p: ConsolePanels): boolean {
  return runsView(p.runs) === "PickTwoView";
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function compareShown(p: ConsolePanels): boolean {
  return p.runs.comparing || p.runs.runTotal >= 2;
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function canToggleCompare(p: ConsolePanels): boolean {
  return compareShown(p);
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function toggleCompare(p: ConsolePanels): ConsolePanels {
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canToggleCompare(p)) ==> stepNewViewerStartsThePanelsAgain(p, "toggleCompare", \result)
  return { ...p, runs: ({ ...p.runs, comparing: !p.runs.comparing, picked: 0, diff: "NoDiff" } as RunCompare) };
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function canPickRun(p: ConsolePanels, alreadyPicked: boolean): boolean {
  return p.runs.comparing && (alreadyPicked ? p.runs.picked > 0 : p.runs.picked < p.runs.runTotal);
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function pickRun(p: ConsolePanels, alreadyPicked: boolean): ConsolePanels {
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canPickRun(p, alreadyPicked)) ==> stepNewViewerStartsThePanelsAgain(p, "pickRun", \result)
  const local_0 = alreadyPicked ? exact_consolePanels(p.runs.picked - 1) : (p.runs.picked >= maxRunPicks ? maxRunPicks : exact_consolePanels(p.runs.picked + 1));
  return { ...p, runs: ({ ...p.runs, picked: local_0, diff: local_0 === maxRunPicks ? "DiffLoading" : "NoDiff" } as RunCompare) };
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysPicksAreAtMostTwo(p: ConsolePanels): boolean {
  return p.runs.picked >= 0 && p.runs.picked <= maxRunPicks && p.runs.picked <= p.runs.runTotal;
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysCompareNeedsTwoRuns(p: ConsolePanels): boolean {
  return !p.runs.comparing || p.runs.runTotal >= 2;
}

/** Story: Compare two matching runs / Compare opens only with two runs, and a third pick drops the oldest (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysPicksNeedCompare(p: ConsolePanels): boolean {
  return !(p.runs.picked > 0) || p.runs.comparing;
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function canReceiveDiff(p: ConsolePanels): boolean {
  return p.runs.diff === "DiffLoading";
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function receiveDiff(p: ConsolePanels, loaded: boolean): ConsolePanels {
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canReceiveDiff(p)) ==> stepNewViewerStartsThePanelsAgain(p, "receiveDiff", \result)
  return { ...p, runs: ({ ...p.runs, diff: loaded ? "DiffShown" : "DiffFailed" } as RunCompare) };
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function diffRowShown(valueA: number, valueB: number): boolean {
  return valueA !== 0 || valueB !== 0;
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysDiffNeedsTwoPicks(p: ConsolePanels): boolean {
  return !(p.runs.diff !== "NoDiff") || (p.runs.comparing && p.runs.picked === maxRunPicks);
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawZeroMeasureIsHidden(valueA: number, valueB: number): boolean {
  //@ ensures \result === true
  return !diffRowShown(valueA, valueB) === (valueA === 0 && valueB === 0);
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesDiffShown(p: ConsolePanels): boolean {
  return runsView(p.runs) === "DiffShownView";
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesDiffFailed(p: ConsolePanels): boolean {
  return runsView(p.runs) === "DiffFailedView";
}

/** Story: Compare two matching runs / The difference loads once two runs are picked (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesDiffLoading(p: ConsolePanels): boolean {
  return runsView(p.runs) === "DiffLoadingView";
}

/** Story: Read the health numbers of an app / The metrics tab shows truth numbers only in the simulated world, and bias and cost only on real data (spec/consolePanels.md) @throws {never} */
//@ pure
export function workStaff(staff: PanelStaff): consoleWorkspace_StaffView {
  return { mode: staff.mode === "SimulatedPanels" ? "SimulatedWorld" : (staff.mode === "RealActing" ? "RealWithService" : "RealWithoutService"), safety: false, admin: staff.admin, analyst: staff.analyst, simRole: staff.simRole, globalPii: false };
}

/** Story: Read the health numbers of an app / The metrics tab shows truth numbers only in the simulated world, and bias and cost only on real data (spec/consolePanels.md) @throws {never} */
//@ pure
export function metricsSectionShown(section: MetricsSection, staff: PanelStaff): boolean {
  return section === "TruthSection" ? staff.mode === "SimulatedPanels" : consoleWorkspace_panelAllowed("BiasPanel", workStaff(staff));
}

/** Story: Read the health numbers of an app / The metrics tab shows truth numbers only in the simulated world, and bias and cost only on real data (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawTruthAndRealDataNeverMeet(panelStaff: PanelStaff): boolean {
  //@ ensures \result === true
  return !(metricsSectionShown("TruthSection", panelStaff) && metricsSectionShown("CostSection", panelStaff));
}

/** Story: Read the health numbers of an app / The metrics tab shows truth numbers only in the simulated world, and bias and cost only on real data (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawCostNeedsTheAnalystRole(panelStaff: PanelStaff): boolean {
  //@ ensures \result === true
  return !metricsSectionShown("CostSection", panelStaff) || panelStaff.analyst;
}

/** Story: Read the health numbers of an app / The bias monitor alerts below 0.8 times the outcome of everyone (spec/consolePanels.md) @throws {never} */
//@ pure
export function biasAlert(ratioHundredths: number): boolean {
  return ratioHundredths < biasAlertBelow;
}

/** Story: Read the health numbers of an app / The bias monitor alerts below 0.8 times the outcome of everyone (spec/consolePanels.md) @throws {never} */
//@ pure
export function biasSummary(alertCount: number): BiasSummary {
  return alertCount > 0 ? "GroupsBelowAlert" : "NoGroupBelowNote";
}

/** Story: Read the health numbers of an app / The bias monitor alerts below 0.8 times the outcome of everyone (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawLowerRatioStaysAnAlert(ratioHundredths: number): boolean {
  //@ ensures \result === true
  return !biasAlert(ratioHundredths) || biasAlert(exact_consolePanels(ratioHundredths - 1));
}

/** Story: Read the health numbers of an app / The bias monitor alerts below 0.8 times the outcome of everyone (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawEqualOutcomeIsNoAlert(ratioHundredths: number): boolean {
  //@ ensures \result === true
  return !(ratioHundredths >= 100) || !biasAlert(ratioHundredths);
}

/** Story: Read the health numbers of an app / A cost budget turns amber at 80 percent and red at 100 percent (spec/consolePanels.md) @throws {never} */
//@ pure
export function budgetMark(sharePercent: number): BudgetMark {
  return sharePercent >= 100 ? "BudgetOver" : (sharePercent >= 80 ? "BudgetNear" : "BudgetOk");
}

/** Story: Read the health numbers of an app / A cost budget turns amber at 80 percent and red at 100 percent (spec/consolePanels.md) @throws {never} */
//@ pure
export function costView(answer: consoleWorkspace_PanelAnswer): consoleWorkspace_PanelView {
  return answer === "NotAnswered" ? "PanelLoading" : (answer === "AnswerForbidden" ? "PanelForbidden" : (answer === "AnswerRows" ? "PanelRows" : "PanelFailed"));
}

/** Story: Read the health numbers of an app / A cost budget turns amber at 80 percent and red at 100 percent (spec/consolePanels.md) @throws {never} */
//@ pure
export function costKindShown(daysWithKind: number): boolean {
  return daysWithKind > 0;
}

/** Story: Read the health numbers of an app / A cost budget turns amber at 80 percent and red at 100 percent (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawBudgetMarkGrowsWithUse(sharePercent: number): boolean {
  //@ ensures \result === true
  return (!(budgetMark(sharePercent) === "BudgetOver") || budgetMark(exact_consolePanels(sharePercent + 1)) === "BudgetOver") && (!(budgetMark(sharePercent) !== "BudgetOk") || budgetMark(exact_consolePanels(sharePercent + 1)) !== "BudgetOk");
}

/** Story: Read the health numbers of an app / A cost budget turns amber at 80 percent and red at 100 percent (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawRefusedCostShowsNoNumber(answer: consoleWorkspace_PanelAnswer): boolean {
  //@ ensures \result === true
  return (costView(answer) === "PanelRows") === (answer === "AnswerRows");
}

/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) @throws {never} */
//@ pure
export function countdownMark(overdue: boolean, leftMs: number): CountdownMark {
  return overdue || leftMs < countdownUrgentWithinMs ? "CountdownUrgent" : (leftMs < countdownNearWithinMs ? "CountdownNear" : "CountdownCalm");
}

/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) @throws {never} */
//@ pure
export function countdownText(overdue: boolean, leftMs: number): CountdownText {
  return overdue ? "CountdownOverdue" : (leftMs <= 0 ? "CountdownDueNow" : "CountdownTimeLeft");
}

/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawLessTimeIsNeverCalmer(overdue: boolean, leftMs: number): boolean {
  //@ ensures \result === true
  return (!(countdownMark(overdue, leftMs) === "CountdownUrgent") || countdownMark(overdue, exact_consolePanels(leftMs - 1)) === "CountdownUrgent") && (!(countdownMark(overdue, leftMs) !== "CountdownCalm") || countdownMark(overdue, exact_consolePanels(leftMs - 1)) !== "CountdownCalm");
}

/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawOverdueIsRedAndSaysOverdue(leftMs: number): boolean {
  //@ ensures \result === true
  return countdownMark(true, leftMs) === "CountdownUrgent" && countdownText(true, leftMs) === "CountdownOverdue";
}

/** Story: Read the health numbers of an app / A deadline countdown turns amber under an hour and red under ten minutes (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawDueNowIsRed(leftMs: number): boolean {
  //@ ensures \result === true
  return !(countdownText(false, leftMs) === "CountdownDueNow") || countdownMark(false, leftMs) === "CountdownUrgent";
}

/** Story: Read the health numbers of an app / The proactive rate and the inviter share show their targets (spec/consolePanels.md) @throws {never} */
//@ pure
export function proactiveWarns(rateHundredths: number): boolean {
  return rateHundredths > maxProactiveHundredths;
}

/** Story: Read the health numbers of an app / The proactive rate and the inviter share show their targets (spec/consolePanels.md) @throws {never} */
//@ pure
export function inviterMark(known: boolean, sharePercent: number): ShareMark {
  return !known ? "ShareUnknown" : (sharePercent >= inviterTargetPercent ? "ShareMet" : "ShareBelow");
}

/** Story: Read the health numbers of an app / The proactive rate and the inviter share show their targets (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawTwoMessagesAWeekDoNotWarn(rateHundredths: number): boolean {
  //@ ensures \result === true
  return !(rateHundredths <= 200) || !proactiveWarns(rateHundredths);
}

/** Story: Read the health numbers of an app / Confirmed proactive delivery contributes to the staff rate (spec/consolePanels.md) @throws {never} */
//@ pure
export function confirmsProactiveDelivery(status: string): boolean {
  return confirmedProactiveDeliveryStatuses.reduce((confirmed: boolean, candidate: string) => confirmed || status === candidate, false);
}

/** Story: Read the health numbers of an app / Confirmed proactive delivery contributes to the staff rate (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawAcceptedProactiveDeliveryIsUnconfirmed(status: string): boolean {
  //@ ensures \result === true
  return !(status === "queued" || status === "accepted" || status === "sent") || !confirmsProactiveDelivery(status);
}

/** Story: Read the health numbers of an app / Proactive load uses observed member time (spec/consolePanels.md) @throws {never} */
//@ pure
export function observedMembershipMs(start: number, end: number, joinedAt: number): number {
  return end < start || end < joinedAt ? 0 : (start < joinedAt ? exact_consolePanels(end - joinedAt) : exact_consolePanels(end - start));
}

/** Story: Read the health numbers of an app / Proactive load uses observed member time (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawFutureJoinAddsNoMemberTime(start: number, end: number, joinedAt: number): boolean {
  //@ ensures \result === true
  return !(end < joinedAt) || observedMembershipMs(start, end, joinedAt) === 0;
}

/** Story: Read the health numbers of an app / Proactive load uses observed member time (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawMembershipTimeIsWithinTheReport(start: number, end: number, joinedAt: number): boolean {
  //@ ensures \result === true
  return observedMembershipMs(start, end, joinedAt) >= 0 && (!(start <= end) || observedMembershipMs(start, end, joinedAt) <= exact_consolePanels(end - start));
}

/** Story: Read the health numbers of an app / The simulated interruption proxy keeps each STOP window (spec/consolePanels.md) @throws {never} */
//@ pure
export function stopRejectsInterruption(sentAt: number, stopAt: number): boolean {
  return sentAt <= stopAt && exact_consolePanels(stopAt - sentAt) <= interruptionProxyWindowMs;
}

/** Story: Read the health numbers of an app / The simulated interruption proxy keeps each STOP window (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawStopOutsideInterruptionWindowDoesNotReject(sentAt: number, stopAt: number): boolean {
  //@ ensures \result === true
  return !(stopAt < sentAt || exact_consolePanels(stopAt - sentAt) > interruptionProxyWindowMs) || !stopRejectsInterruption(sentAt, stopAt);
}

/** Story: Follow events in the feed and the pipeline / The feed segments group the event kinds (spec/consolePanels.md) @throws {never} */
//@ pure
export function feedShows(group: EventGroup, segment: FeedSegment, playerEvent: boolean, feedSize: number): boolean {
  return segment === "AllEvents" ? !(group === "JoinGroup" && feedSize >= joinsHiddenFrom) : (segment === "PeopleEvents" ? group === "JoinGroup" || group === "PeopleGroup" : (segment === "SafetyEvents" ? group === "SafetyGroup" : (segment === "SystemEvents" ? group === "SystemGroup" : playerEvent)));
}

/** Story: Follow events in the feed and the pipeline / The feed segments group the event kinds (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawPeopleEventsAlwaysShowInAll(feedSize: number): boolean {
  //@ ensures \result === true
  return feedShows("PeopleGroup", "AllEvents", false, feedSize);
}

/** Story: Follow events in the feed and the pipeline / The feed segments group the event kinds (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawSafetyEventsShowInTheSafetySegment(playerEvent: boolean, feedSize: number): boolean {
  //@ ensures \result === true
  return feedShows("SafetyGroup", "SafetyEvents", playerEvent, feedSize);
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function feedSegmentOffered(segment: FeedSegment, staff: PanelStaff): boolean {
  return segment !== "MineEvents" || staff.mode === "SimulatedPanels";
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function feedSegmentNow(segment: FeedSegment, staff: PanelStaff): FeedSegment {
  return feedSegmentOffered(segment, staff) ? segment : "AllEvents";
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function feedEmptyNote(feedEmpty: boolean, canStep: boolean, focused: boolean): FeedNote {
  return feedEmpty ? (canStep ? "PressPlayNote" : "NoEventsInRangeNote") : (focused || canStep ? "NothingMatchesNote" : "NoEventsInRangeNote");
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function canChooseFeedSegment(p: ConsolePanels, segment: FeedSegment): boolean {
  return feedSegmentOffered(segment, p.staff);
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function chooseFeedSegment(p: ConsolePanels, segment: FeedSegment): ConsolePanels {
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canChooseFeedSegment(p, segment)) ==> stepNewViewerStartsThePanelsAgain(p, "chooseFeedSegment", \result)
  return { ...p, feedSegment: segment };
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysMineSegmentIsSimulated(p: ConsolePanels): boolean {
  return !(p.feedSegment === "MineEvents") || p.staff.mode === "SimulatedPanels";
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawShownSegmentIsOffered(segment: FeedSegment, panelStaff: PanelStaff): boolean {
  //@ ensures \result === true
  return feedSegmentOffered(feedSegmentNow(segment, panelStaff), panelStaff);
}

/** Story: Follow events in the feed and the pipeline / The mine segment exists only in the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesMineSegment(p: ConsolePanels): boolean {
  return p.feedSegment === "MineEvents";
}

/** Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network (spec/consolePanels.md) @throws {never} */
//@ pure
export function columnShown(stateFilter: StateFilter, column: PipelineColumn): boolean {
  return stateFilter === "AnyState" ? true : (stateFilter === "ReviewStates" ? column === "ReviewColumn" : (stateFilter === "OpenStates" ? column === "OpenColumn" : (stateFilter === "MetStates" ? column === "MetColumn" : column === "ClosedColumn")));
}

/** Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network (spec/consolePanels.md) @throws {never} */
//@ pure
export function ladderView(networkKnown: boolean, stubNetwork: boolean): LadderView {
  return !networkKnown ? "NoLadder" : (stubNetwork ? "StubLadderNote" : "ConsentLadder");
}

/** Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawEveryColumnShowsWithoutAFilter(column: PipelineColumn): boolean {
  //@ ensures \result === true
  return columnShown("AnyState", column);
}

/** Story: Follow events in the feed and the pipeline / The pipeline shows the columns of the state filter, and the ladder of a consent network (spec/consolePanels.md) @throws {never} */
//@ pure
export function lawAStateFilterKeepsOneColumnGroup(stateFilter: StateFilter): boolean {
  //@ ensures \result === true
  return !(stateFilter !== "AnyState") || !(columnShown(stateFilter, "ReviewColumn") && columnShown(stateFilter, "ClosedColumn"));
}

/** Story: Play the game tab and its levels / The game tab shows the score of the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function gameView(g: GamePanel): GameView {
  return !g.present ? "NoGameView" : (g.over ? "GameOverView" : "GamePlayingView");
}

/** Story: Play the game tab and its levels / The game tab shows the score of the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function canReceiveGame(p: ConsolePanels): boolean {
  return p.staff.mode === "SimulatedPanels";
}

/** Story: Play the game tab and its levels / The game tab shows the score of the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function receiveGame(p: ConsolePanels, present: boolean, over: boolean, levelPlaying: boolean): ConsolePanels {
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canReceiveGame(p)) ==> stepNewViewerStartsThePanelsAgain(p, "receiveGame", \result)
  return { ...p, game: ({ ...p.game, present: present, over: present && over, levelPlaying: present && levelPlaying, levelChecked: p.game.levelChecked && present && levelPlaying } as GamePanel) };
}

/** Story: Play the game tab and its levels / The game tab shows the score of the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysGameWorkIsSimulated(p: ConsolePanels): boolean {
  return !(p.game.present || p.game.resetSent || p.game.levelChecked) || p.staff.mode === "SimulatedPanels";
}

/** Story: Play the game tab and its levels / The game tab shows the score of the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesGamePlaying(p: ConsolePanels): boolean {
  return gameView(p.game) === "GamePlayingView";
}

/** Story: Play the game tab and its levels / The game tab shows the score of the simulated world (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesGameOver(p: ConsolePanels): boolean {
  return gameView(p.game) === "GameOverView";
}

/** Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer (spec/consolePanels.md) @throws {never} */
//@ pure
export function gameControlsShown(p: ConsolePanels): boolean {
  return panelWritesOffered(p.staff) && p.staff.admin && p.game.present;
}

/** Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer (spec/consolePanels.md) @throws {never} */
//@ pure
export function reviewerSwitchShown(p: ConsolePanels): boolean {
  return gameControlsShown(p);
}

/** Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer (spec/consolePanels.md) @throws {never} */
//@ pure
export function canResetWorld(p: ConsolePanels, chooseLevel: boolean): boolean {
  return gameControlsShown(p);
}

/** Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer (spec/consolePanels.md) @throws {never} */
//@ pure
export function resetWorld(p: ConsolePanels, chooseLevel: boolean): ConsolePanels {
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canResetWorld(p, chooseLevel)) ==> stepNewViewerStartsThePanelsAgain(p, "resetWorld", \result)
  return { ...p, game: ({ ...p.game, over: false, levelPlaying: chooseLevel, resetSent: true, levelChecked: false } as GamePanel) };
}

/** Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysResetNeedsAnAdmin(p: ConsolePanels): boolean {
  return !p.game.resetSent || p.staff.admin;
}

/** Story: Play the game tab and its levels / Only an admin resets the world, chooses a level or chooses the reviewer (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesWorldReset(p: ConsolePanels): boolean {
  return p.game.resetSent && p.game.levelPlaying;
}

/** Story: Play the game tab and its levels / A player checks the level that plays (spec/consolePanels.md) @throws {never} */
//@ pure
export function levelCheckShown(p: ConsolePanels): boolean {
  return panelWritesOffered(p.staff) && p.staff.simRole && p.game.present && p.game.levelPlaying;
}

/** Story: Play the game tab and its levels / A player checks the level that plays (spec/consolePanels.md) @throws {never} */
//@ pure
export function canCheckLevel(p: ConsolePanels): boolean {
  return levelCheckShown(p);
}

/** Story: Play the game tab and its levels / A player checks the level that plays (spec/consolePanels.md) @throws {never} */
//@ pure
export function checkLevel(p: ConsolePanels): ConsolePanels {
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysAdminHoldsAnalystAndSimRole(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysRealOnlyServerShowsRealData(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysLabNeedsTheAnalystRole(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysActiveRunsAreRuns(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysRunCountIsNeverNegative(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysLabStartIsSimulated(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysPicksAreAtMostTwo(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysCompareNeedsTwoRuns(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysPicksNeedCompare(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysDiffNeedsTwoPicks(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysMineSegmentIsSimulated(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysGameWorkIsSimulated(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysResetNeedsAnAdmin(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> alwaysLevelCheckNeedsALevel(\result)
  //@ ensures (inv(p) && canCheckLevel(p)) ==> stepNewViewerStartsThePanelsAgain(p, "checkLevel", \result)
  return { ...p, game: ({ ...p.game, levelChecked: true } as GamePanel) };
}

/** Story: Play the game tab and its levels / A player checks the level that plays (spec/consolePanels.md) @throws {never} */
//@ pure
export function alwaysLevelCheckNeedsALevel(p: ConsolePanels): boolean {
  return !p.game.levelChecked || (p.game.levelPlaying && p.staff.simRole);
}

/** Story: Play the game tab and its levels / A player checks the level that plays (spec/consolePanels.md) @throws {never} */
//@ pure
export function sometimesLevelChecked(p: ConsolePanels): boolean {
  return p.game.levelChecked;
}

function adapter_field_consolePanels(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ConsolePanels, event: Event): boolean {
  if (event.type === "receiveViewer") return canReceiveViewer(current, event.viewMode, event.realOnly);
  if (event.type === "receiveLab") return canReceiveLab(current, event.runCount);
  if (event.type === "startLab") return canStartLab(current, event.armCount, event.seedCount, event.days);
  if (event.type === "receiveLabStart") return canReceiveLabStart(current);
  if (event.type === "receiveRuns") return canReceiveRuns(current, event.runTotal);
  if (event.type === "toggleCompare") return canToggleCompare(current);
  if (event.type === "pickRun") return canPickRun(current, event.alreadyPicked);
  if (event.type === "receiveDiff") return canReceiveDiff(current);
  if (event.type === "chooseFeedSegment") return canChooseFeedSegment(current, event.segment);
  if (event.type === "receiveGame") return canReceiveGame(current);
  if (event.type === "resetWorld") return canResetWorld(current, event.chooseLevel);
  if (event.type === "checkLevel") return canCheckLevel(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ConsolePanels, event: Event): ConsolePanels {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "receiveViewer") return canReceiveViewer(current, event.viewMode, event.realOnly) ? receiveViewer(current, event.viewMode, event.analystRole, event.adminRole, event.simRoleHeld, event.realOnly) : current;
  if (event.type === "receiveLab") return canReceiveLab(current, event.runCount) ? receiveLab(current, event.labOn, event.runCount, event.activeRuns) : current;
  if (event.type === "startLab") return canStartLab(current, event.armCount, event.seedCount, event.days) ? startLab(current, event.armCount, event.seedCount, event.days) : current;
  if (event.type === "receiveLabStart") return canReceiveLabStart(current) ? receiveLabStart(current, event.accepted) : current;
  if (event.type === "receiveRuns") return canReceiveRuns(current, event.runTotal) ? receiveRuns(current, event.runTotal) : current;
  if (event.type === "toggleCompare") return canToggleCompare(current) ? toggleCompare(current) : current;
  if (event.type === "pickRun") return canPickRun(current, event.alreadyPicked) ? pickRun(current, event.alreadyPicked) : current;
  if (event.type === "receiveDiff") return canReceiveDiff(current) ? receiveDiff(current, event.loaded) : current;
  if (event.type === "chooseFeedSegment") return canChooseFeedSegment(current, event.segment) ? chooseFeedSegment(current, event.segment) : current;
  if (event.type === "receiveGame") return canReceiveGame(current) ? receiveGame(current, event.present, event.over, event.levelPlaying) : current;
  if (event.type === "resetWorld") return canResetWorld(current, event.chooseLevel) ? resetWorld(current, event.chooseLevel) : current;
  if (event.type === "checkLevel") return canCheckLevel(current) ? checkLevel(current) : current;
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
    if (type === "receiveViewer") { const r0 = Object.hasOwn(raw, "viewMode") ? raw["viewMode"] : undefined; const p0 = (r0 === "SimulatedPanels" || r0 === "RealActing" || r0 === "RealReadOnly") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "analystRole") ? raw["analystRole"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "adminRole") ? raw["adminRole"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "simRoleHeld") ? raw["simRoleHeld"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "realOnly") ? raw["realOnly"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "receiveViewer", viewMode: p0, analystRole: p1, adminRole: p2, simRoleHeld: p3, realOnly: p4 }; }
    if (type === "receiveLab") { const r0 = Object.hasOwn(raw, "labOn") ? raw["labOn"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "runCount") ? raw["runCount"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "activeRuns") ? raw["activeRuns"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "receiveLab", labOn: p0, runCount: p1, activeRuns: p2 }; }
    if (type === "startLab") { const r0 = Object.hasOwn(raw, "armCount") ? raw["armCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "seedCount") ? raw["seedCount"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "days") ? raw["days"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "startLab", armCount: p0, seedCount: p1, days: p2 }; }
    if (type === "receiveLabStart") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveLabStart", accepted: p0 }; }
    if (type === "receiveRuns") { const r0 = Object.hasOwn(raw, "runTotal") ? raw["runTotal"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveRuns", runTotal: p0 }; }
    if (type === "toggleCompare") return { type: "toggleCompare" };
    if (type === "pickRun") { const r0 = Object.hasOwn(raw, "alreadyPicked") ? raw["alreadyPicked"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "pickRun", alreadyPicked: p0 }; }
    if (type === "receiveDiff") { const r0 = Object.hasOwn(raw, "loaded") ? raw["loaded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "receiveDiff", loaded: p0 }; }
    if (type === "chooseFeedSegment") { const r0 = Object.hasOwn(raw, "segment") ? raw["segment"] : undefined; const p0 = (r0 === "AllEvents" || r0 === "PeopleEvents" || r0 === "SafetyEvents" || r0 === "SystemEvents" || r0 === "MineEvents") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "chooseFeedSegment", segment: p0 }; }
    if (type === "receiveGame") { const r0 = Object.hasOwn(raw, "present") ? raw["present"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "over") ? raw["over"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "levelPlaying") ? raw["levelPlaying"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "receiveGame", present: p0, over: p1, levelPlaying: p2 }; }
    if (type === "resetWorld") { const r0 = Object.hasOwn(raw, "chooseLevel") ? raw["chooseLevel"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "resetWorld", chooseLevel: p0 }; }
    if (type === "checkLevel") return { type: "checkLevel" };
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
export function parseState(x: unknown): ConsolePanels | undefined {
  try {
    const parse_PanelStaff = (v: unknown): PanelStaff | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_consolePanels(o0, "mode"); const f0_v0 = (f0_r0 === "SimulatedPanels" || f0_r0 === "RealActing" || f0_r0 === "RealReadOnly") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consolePanels(o0, "analyst"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consolePanels(o0, "admin"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consolePanels(o0, "simRole"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consolePanels(o0, "realOnlyServer"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { mode: f0_v0, analyst: f0_v1, admin: f0_v2, simRole: f0_v3, realOnlyServer: f0_v4 }; };
    const parse_LabState = (v: unknown): LabState | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_consolePanels(o0, "phase"); const f0_v0 = (f0_r0 === "LabWaiting" || f0_r0 === "LabOff" || f0_r0 === "LabReady" || f0_r0 === "LabStarting" || f0_r0 === "LabStartRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consolePanels(o0, "runCount"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consolePanels(o0, "activeRuns"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, runCount: f0_v1, activeRuns: f0_v2 }; };
    const parse_RunCompare = (v: unknown): RunCompare | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_consolePanels(o0, "runTotal"); const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consolePanels(o0, "comparing"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consolePanels(o0, "picked"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consolePanels(o0, "diff"); const f0_v3 = (f0_r3 === "NoDiff" || f0_r3 === "DiffLoading" || f0_r3 === "DiffShown" || f0_r3 === "DiffFailed") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { runTotal: f0_v0, comparing: f0_v1, picked: f0_v2, diff: f0_v3 }; };
    const parse_GamePanel = (v: unknown): GamePanel | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_consolePanels(o0, "present"); const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consolePanels(o0, "over"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consolePanels(o0, "levelPlaying"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consolePanels(o0, "resetSent"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consolePanels(o0, "levelChecked"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { present: f0_v0, over: f0_v1, levelPlaying: f0_v2, resetSent: f0_v3, levelChecked: f0_v4 }; };
    const parse_ConsolePanels = (v: unknown): ConsolePanels | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_consolePanels(o0, "staff"); const f0_v0 = parse_PanelStaff(f0_r0); if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consolePanels(o0, "lab"); const f0_v1 = parse_LabState(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_consolePanels(o0, "runs"); const f0_v2 = parse_RunCompare(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_consolePanels(o0, "feedSegment"); const f0_v3 = (f0_r3 === "AllEvents" || f0_r3 === "PeopleEvents" || f0_r3 === "SafetyEvents" || f0_r3 === "SystemEvents" || f0_r3 === "MineEvents") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_consolePanels(o0, "game"); const f0_v4 = parse_GamePanel(f0_r4); if (f0_v4 === undefined) return undefined; return { staff: f0_v0, lab: f0_v1, runs: f0_v2, feedSegment: f0_v3, game: f0_v4 }; };
    const parsed: ConsolePanels | undefined = parse_ConsolePanels(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ConsolePanels {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_consolePanels(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_consolePanels(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_consolePanels(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_consolePanels((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
