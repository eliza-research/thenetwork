// GENERATED from spec/probeReply.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Make a choice about a proposed opportunity / A model reading cannot replace a definite or qualified answer (spec/probeReply.md) */
export type ReplyReading = "KeepOffline" | "HeardYes" | "HeardNo";
/** Story: Make a choice about a proposed opportunity / A direct request to proceed without the member declines the offer (spec/probeReply.md) */
export type ParticipationWithdrawal = "NoWithdrawalWords" | "DirectWithdrawal" | "QualifiedWithdrawal";
/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) */
export type ClarifiedTimeReading = "KeepProbeAnswer" | "UseExplicitProbeTimes" | "AwaitExplicitProbeTimes";
/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) */
export type LateProbeRoute = "TellProbeEnded" | "TellPlanChanged" | "AlreadyToldProbeEnded" | "NotALateProbeAnswer";


/** Story: Make a choice about a proposed opportunity / A model reading cannot replace a definite or qualified answer (spec/probeReply.md) @throws {never} */
//@ pure
export function probeReplyReading(offlineUnclear: boolean, offlineFoundNothing: boolean, modelConsent: string): ReplyReading {
  return offlineUnclear && offlineFoundNothing ? (modelConsent === "yes" ? "HeardYes" : (modelConsent === "no" ? "HeardNo" : "KeepOffline")) : "KeepOffline";
}

/** Story: Make a choice about a proposed opportunity / A model reading cannot replace a definite or qualified answer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAQualifiedAnswerCannotBeOverridden(modelConsent: string): boolean {
  //@ ensures \result === true
  return probeReplyReading(true, false, modelConsent) === "KeepOffline";
}

/** Story: Make a choice about a proposed opportunity / A model reading cannot replace a definite or qualified answer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawADefiniteAnswerCannotBeOverridden(offlineFoundNothing: boolean, modelConsent: string): boolean {
  //@ ensures \result === true
  return probeReplyReading(false, offlineFoundNothing, modelConsent) === "KeepOffline";
}

/** Story: Make a choice about a proposed opportunity / A direct request to proceed without the member declines the offer (spec/probeReply.md) @throws {never} */
//@ pure
export function participationWithdrawalReading(hasWithdrawalWords: boolean, direct: boolean): ParticipationWithdrawal {
  return !hasWithdrawalWords ? "NoWithdrawalWords" : (direct ? "DirectWithdrawal" : "QualifiedWithdrawal");
}

/** Story: Make a choice about a proposed opportunity / A direct request to proceed without the member declines the offer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawIndirectWithdrawalNeedsAnAnswer(modelConsent: string): boolean {
  //@ ensures \result === true
  return participationWithdrawalReading(true, false) === "QualifiedWithdrawal" && probeReplyReading(true, false, modelConsent) === "KeepOffline";
}

/** Story: Make a choice about a proposed opportunity / A direct request to proceed without the member declines the offer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawDirectWithdrawalKeepsTheRefusal(modelConsent: string): boolean {
  //@ ensures \result === true
  return participationWithdrawalReading(true, true) === "DirectWithdrawal" && probeReplyReading(false, false, modelConsent) === "KeepOffline";
}

/** Story: Make a choice about a proposed opportunity / A qualifier or adverb after neither still refuses the named time (spec/probeReply.md) @throws {never} */
//@ pure
export function neitherQualifierRefusal(neitherAfterTime: boolean, qualifierAfterNeither: boolean, directStatement: boolean): boolean {
  return (neitherAfterTime || qualifierAfterNeither) && directStatement;
}

/** Story: Make a choice about a proposed opportunity / A qualifier or adverb after neither still refuses the named time (spec/probeReply.md) @throws {never} */
//@ pure
export function lawNeitherQualifierRefusesNamedTime(neitherAfterTime: boolean): boolean {
  //@ ensures \result === true
  return neitherQualifierRefusal(neitherAfterTime, true, true);
}

/** Story: Make a choice about a proposed opportunity / A clear yes uses the chosen times when the member names them (spec/probeReply.md) @throws {never} */
//@ pure
export function pickedTimes(chosen: string[], offered: string[]): string[] {
  return chosen.length > 0 ? chosen : offered;
}

/** Story: Make a choice about a proposed opportunity / A yes that refuses the remainder as well does not book it (spec/probeReply.md) @throws {never} */
//@ pure
export function yesBooksRefusedRemainder(refusedRemainder: boolean, affirmedRemainder: boolean): boolean {
  return !refusedRemainder || affirmedRemainder;
}

/** Story: Make a choice about a proposed opportunity / A yes that refuses the remainder as well does not book it (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAYesThatRefusesTheRemainderBooksNothing(refusedRemainder: boolean): boolean {
  //@ ensures \result === true
  return !refusedRemainder || !yesBooksRefusedRemainder(refusedRemainder, false);
}

/** Story: Make a choice about a proposed opportunity / A yes that refuses the remainder as well does not book it (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAnAffirmedRemainderBooksTheRest(refusedRemainder: boolean): boolean {
  //@ ensures \result === true
  return !refusedRemainder || yesBooksRefusedRemainder(refusedRemainder, true);
}

/** Story: Make a choice about a proposed opportunity / A direct ordinal selects that position in the offer (spec/probeReply.md) @throws {never} */
//@ pure
export function probeOrdinalIndex(ordinal: number, optionCount: number): number {
  return ordinal === -1 && optionCount > 0 ? exact_probeReply(optionCount - 1) : (ordinal >= 0 && ordinal < optionCount ? ordinal : -1);
}

/** Story: Make a choice about a proposed opportunity / A direct ordinal selects that position in the offer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawSelectedOrdinalIsOffered(ordinal: number, optionCount: number): boolean {
  //@ ensures \result === true
  return !(probeOrdinalIndex(ordinal, optionCount) >= 0) || probeOrdinalIndex(ordinal, optionCount) < optionCount;
}

/** Story: Make a choice about a proposed opportunity / A day group selects only offered slots in that group (spec/probeReply.md) @throws {never} */
//@ pure
export function probeGroupIncludes(groupWeekend: boolean, offeredWeekend: boolean, needsEvening: boolean, offeredEvening: boolean, namesPart: boolean, partMatches: boolean): boolean {
  return groupWeekend === offeredWeekend && (!needsEvening || offeredEvening) && (!namesPart || partMatches);
}

/** Story: Make a choice about a proposed opportunity / A day group selects only offered slots in that group (spec/probeReply.md) @throws {never} */
//@ pure
export function lawProbeGroupDoesNotCrossWeekBoundary(groupWeekend: boolean, offeredWeekend: boolean, needsEvening: boolean, offeredEvening: boolean, namesPart: boolean, partMatches: boolean): boolean {
  //@ ensures \result === true
  return !probeGroupIncludes(groupWeekend, offeredWeekend, needsEvening, offeredEvening, namesPart, partMatches) || groupWeekend === offeredWeekend;
}

/** Story: Make a choice about a proposed opportunity / Remove a named exclusion from the offered alternatives (spec/probeReply.md) @throws {never} */
//@ pure
export function probeExclusionAlternative(needsPart: boolean, partMatches: boolean, excluded: boolean, contradicted: boolean): boolean {
  return !(excluded || contradicted) && (!needsPart || partMatches);
}

/** Story: Make a choice about a proposed opportunity / Remove a named exclusion from the offered alternatives (spec/probeReply.md) @throws {never} */
//@ pure
export function lawProbeExclusionNeverRestoresExcludedTime(needsPart: boolean, partMatches: boolean, contradicted: boolean): boolean {
  //@ ensures \result === true
  return !probeExclusionAlternative(needsPart, partMatches, true, contradicted);
}

/** Story: Make a choice about a proposed opportunity / Remove a named exclusion from the offered alternatives (spec/probeReply.md) @throws {never} */
//@ pure
export function lawProbeExclusionKeepsTimeOfDay(partMatches: boolean, excluded: boolean, contradicted: boolean): boolean {
  //@ ensures \result === true
  return !probeExclusionAlternative(true, partMatches, excluded, contradicted) || partMatches;
}

/** Story: Make a choice about a proposed opportunity / A past time reference leaves the offered time open (spec/probeReply.md) @throws {never} */
//@ pure
export function historicalProbeTimeClause(describesPast: boolean, timeReference: boolean): boolean {
  return describesPast && timeReference;
}

/** Story: Make a choice about a proposed opportunity / A past time reference leaves the offered time open (spec/probeReply.md) @throws {never} */
//@ pure
export function lawPresentProbeTimeKeepsItsClause(timeReference: boolean): boolean {
  //@ ensures \result === true
  return !historicalProbeTimeClause(false, timeReference);
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function probeNeedsExplicitTimeChoice(offeredTimes: boolean, timeChoice: boolean, legacyClarified: boolean, unresolvedTime: boolean): boolean {
  return offeredTimes && (timeChoice || legacyClarified || unresolvedTime);
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function probeClarificationMayAsk(askForTimes: boolean, clarified: boolean, timeChoice: boolean): boolean {
  return askForTimes ? !timeChoice : !clarified;
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function clarifiedBroadTimeChoiceAllowed(explicitChoice: boolean, pairChoice: boolean, offeredCount: number): boolean {
  return explicitChoice && (!pairChoice || offeredCount === 2);
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function clarifiedProbeTimeReading(timeChoice: boolean, answer: string, offeredChoices: number, explicitChoices: number): ClarifiedTimeReading {
  return !timeChoice || answer === "no" || (answer === "yes" && offeredChoices === 0) ? "KeepProbeAnswer" : (answer === "yes" && explicitChoices > 0 ? "UseExplicitProbeTimes" : "AwaitExplicitProbeTimes");
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAClarifiedProbeCannotUseAnImplicitTime(offeredChoices: number): boolean {
  //@ ensures \result === true
  return !(offeredChoices > 0) || clarifiedProbeTimeReading(true, "yes", offeredChoices, 0) === "AwaitExplicitProbeTimes";
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAClarifiedProbeCanUseExplicitTimes(offeredChoices: number, explicitChoices: number): boolean {
  //@ ensures \result === true
  return !(offeredChoices > 0 && explicitChoices > 0) || clarifiedProbeTimeReading(true, "yes", offeredChoices, explicitChoices) === "UseExplicitProbeTimes";
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAnUntimedProbeDoesNotNeedATimeChoice(legacyClarified: boolean, unresolvedTime: boolean): boolean {
  //@ ensures \result === true
  return !probeNeedsExplicitTimeChoice(false, true, legacyClarified, unresolvedTime);
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAProbeTimeQuestionIsAskedOnce(clarified: boolean): boolean {
  //@ ensures \result === true
  return !probeClarificationMayAsk(true, clarified, true);
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function lawASecondQuestionCanClarifyTimes(clarified: boolean): boolean {
  //@ ensures \result === true
  return !clarified || (probeClarificationMayAsk(true, clarified, false) && !probeClarificationMayAsk(false, clarified, false));
}

/** Story: Make a choice about a proposed opportunity / An unresolved offered time needs a time choice (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAClarifiedPairNeedsTwoOfferedTimes(offeredCount: number): boolean {
  //@ ensures \result === true
  return !(offeredCount !== 2) || !clarifiedBroadTimeChoiceAllowed(true, true, offeredCount);
}

/** Story: Make a choice about a proposed opportunity / A suggested alternative needs a separate yes before asking for new times (spec/probeReply.md) @throws {never} */
//@ pure
export function mayRetryCounter(offeredTimes: boolean, separateYes: boolean): boolean {
  return offeredTimes && separateYes;
}

/** Story: Make a choice about a proposed opportunity / A suggested alternative needs a separate yes before asking for new times (spec/probeReply.md) @throws {never} */
//@ pure
export function lawABareCounterDoesNotAccept(offeredTimes: boolean): boolean {
  //@ ensures \result === true
  return !mayRetryCounter(offeredTimes, false);
}

/** Story: Make a choice about a proposed opportunity / A suggested alternative needs a separate yes before asking for new times (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAnUntimedProbeNeedsASeparateAnswer(separateYes: boolean): boolean {
  //@ ensures \result === true
  return !mayRetryCounter(false, separateYes);
}

/** Story: Make a choice about a proposed opportunity / A relative time or duration alone cannot choose an offered slot (spec/probeReply.md) @throws {never} */
//@ pure
export function unboundProbeTimeNeedsClarification(unboundTime: boolean, independentChoice: boolean): boolean {
  return unboundTime && !independentChoice;
}

/** Story: Make a choice about a proposed opportunity / A relative time or duration alone cannot choose an offered slot (spec/probeReply.md) @throws {never} */
//@ pure
export function lawUnboundTimeAloneKeepsTheProbeOpen(modelConsent: string): boolean {
  //@ ensures \result === true
  return unboundProbeTimeNeedsClarification(true, false) && probeReplyReading(true, false, modelConsent) === "KeepOffline";
}

/** Story: Make a choice about a proposed opportunity / An untimed probe needs an answer to the opportunity (spec/probeReply.md) @throws {never} */
//@ pure
export function untimedProbeTimeRejectionNeedsClarification(offeredTimes: boolean, rejectedTimes: boolean, otherwiseUnqualified: boolean): boolean {
  return !offeredTimes && rejectedTimes && otherwiseUnqualified;
}

/** Story: Make a choice about a proposed opportunity / An untimed probe needs an answer to the opportunity (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAnUntimedTimeRejectionKeepsTheProbeOpen(modelConsent: string): boolean {
  //@ ensures \result === true
  return untimedProbeTimeRejectionNeedsClarification(false, true, true) && probeReplyReading(true, false, modelConsent) === "KeepOffline";
}

/** Story: Make a choice about a proposed opportunity / An untimed probe needs an answer to the opportunity (spec/probeReply.md) @throws {never} */
//@ pure
export function lawATimedProbeKeepsItsTimeRejectionRules(rejectedTimes: boolean, otherwiseUnqualified: boolean): boolean {
  //@ ensures \result === true
  return !untimedProbeTimeRejectionNeedsClarification(true, rejectedTimes, otherwiseUnqualified);
}

/** Story: Make a choice about a proposed opportunity / A regular probe needs a receipt before a member can answer (spec/probeReply.md) @throws {never} */
//@ pure
export function regularProbeReplyCurrent(direct: boolean, receiptAccepted: boolean, acceptedAt: number, receivedAt: number, now: number): boolean {
  return direct && receiptAccepted && acceptedAt <= receivedAt && receivedAt <= now;
}

/** Story: Make a choice about a proposed opportunity / A regular probe needs a receipt before a member can answer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawRegularProbeNeedsAReceipt(direct: boolean, acceptedAt: number, receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !regularProbeReplyCurrent(direct, false, acceptedAt, receivedAt, now);
}

/** Story: Make a choice about a proposed opportunity / A regular probe needs a receipt before a member can answer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawRegularProbeNeedsOrderedTimes(acceptedAt: number, receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !regularProbeReplyCurrent(true, true, acceptedAt, receivedAt, now) || (acceptedAt <= receivedAt && receivedAt <= now);
}

/** Story: Make a choice about a proposed opportunity / A regular probe needs a receipt before a member can answer (spec/probeReply.md) @throws {never} */
//@ pure
export function pendingTimeWithdrawalAllowed(direct: boolean, timeRetry: boolean, agreed: boolean, fullRefusal: boolean, agreedAt: number, receivedAt: number, now: number): boolean {
  return direct && timeRetry && agreed && fullRefusal && agreedAt <= receivedAt && receivedAt <= now;
}

/** Story: Make a choice about a proposed opportunity / A regular probe needs a receipt before a member can answer (spec/probeReply.md) @throws {never} */
//@ pure
export function lawPendingTimeWithdrawalNeedsConsent(direct: boolean, timeRetry: boolean, agreed: boolean, fullRefusal: boolean, agreedAt: number, receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !pendingTimeWithdrawalAllowed(direct, timeRetry, agreed, fullRefusal, agreedAt, receivedAt, now) || (agreed && fullRefusal && agreedAt <= receivedAt && receivedAt <= now);
}

/** Story: Make a choice about a proposed opportunity / A short acknowledgement must immediately follow its own probe (spec/probeReply.md) @throws {never} */
//@ pure
export function weakProbeAcknowledgementAllowed(direct: boolean, latestProbe: boolean, uninterrupted: boolean, precedingMessages: number, receiptAccepted: boolean, acceptedAt: number, receivedAt: number, now: number): boolean {
  return regularProbeReplyCurrent(direct, receiptAccepted, acceptedAt, receivedAt, now) && latestProbe && uninterrupted && precedingMessages < 2;
}

/** Story: Make a choice about a proposed opportunity / A short acknowledgement must immediately follow its own probe (spec/probeReply.md) @throws {never} */
//@ pure
export function lawWeakAcknowledgementNeedsLatestProbe(precedingMessages: number, acceptedAt: number, receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !weakProbeAcknowledgementAllowed(true, false, true, precedingMessages, true, acceptedAt, receivedAt, now);
}

/** Story: Make a choice about a proposed opportunity / A short acknowledgement must immediately follow its own probe (spec/probeReply.md) @throws {never} */
//@ pure
export function lawWeakAcknowledgementNeedsUninterruptedTurn(precedingMessages: number, acceptedAt: number, receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !weakProbeAcknowledgementAllowed(true, true, false, precedingMessages, true, acceptedAt, receivedAt, now);
}

/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) @throws {never} */
//@ pure
export function lateProbeRoute(direct: boolean, answered: boolean, latestProbe: boolean, receiptAccepted: boolean, acceptedAt: number, endedAt: number, receivedAt: number, alreadyTold: boolean, latestIsEndNotice: boolean, voided: boolean): LateProbeRoute {
  return alreadyTold ? (direct && answered && latestIsEndNotice ? "AlreadyToldProbeEnded" : "NotALateProbeAnswer") : (direct && answered && latestProbe && receiptAccepted && acceptedAt <= receivedAt && endedAt <= receivedAt ? (voided ? "TellPlanChanged" : "TellProbeEnded") : "NotALateProbeAnswer");
}

/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) @throws {never} */
//@ pure
export function lawALateAnswerIsToldOnce(direct: boolean, answered: boolean, latestProbe: boolean, receiptAccepted: boolean, acceptedAt: number, endedAt: number, receivedAt: number, latestIsEndNotice: boolean, voided: boolean): boolean {
  //@ ensures \result === true
  const local_0: LateProbeRoute = lateProbeRoute(direct, answered, latestProbe, receiptAccepted, acceptedAt, endedAt, receivedAt, true, latestIsEndNotice, voided);
  return local_0 !== "TellProbeEnded" && local_0 !== "TellPlanChanged";
}

/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) @throws {never} */
//@ pure
export function lawASecondLateAnswerOpensNoTurn(latestProbe: boolean, receiptAccepted: boolean, acceptedAt: number, endedAt: number, receivedAt: number, voided: boolean): boolean {
  //@ ensures \result === true
  return lateProbeRoute(true, true, latestProbe, receiptAccepted, acceptedAt, endedAt, receivedAt, true, true, voided) === "AlreadyToldProbeEnded";
}

/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) @throws {never} */
//@ pure
export function lawALateAnswerNeedsTheDeliveredProbe(direct: boolean, answered: boolean, latestProbe: boolean, acceptedAt: number, endedAt: number, receivedAt: number, latestIsEndNotice: boolean, voided: boolean): boolean {
  //@ ensures \result === true
  return lateProbeRoute(direct, answered, latestProbe, false, acceptedAt, endedAt, receivedAt, false, latestIsEndNotice, voided) === "NotALateProbeAnswer";
}

/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAReplyAfterALaterMessageGoesTheNormalWay(direct: boolean, answered: boolean, receiptAccepted: boolean, acceptedAt: number, endedAt: number, receivedAt: number, latestIsEndNotice: boolean, voided: boolean): boolean {
  //@ ensures \result === true
  return lateProbeRoute(direct, answered, false, receiptAccepted, acceptedAt, endedAt, receivedAt, false, latestIsEndNotice, voided) === "NotALateProbeAnswer";
}

/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAnAnswerBeforeTheExpiryIsNotLate(direct: boolean, answered: boolean, latestProbe: boolean, acceptedAt: number, endedAt: number, receivedAt: number, latestIsEndNotice: boolean, voided: boolean): boolean {
  //@ ensures \result === true
  return !(receivedAt < endedAt) || lateProbeRoute(direct, answered, latestProbe, true, acceptedAt, endedAt, receivedAt, false, latestIsEndNotice, voided) === "NotALateProbeAnswer";
}

/** Story: Make a choice about a proposed opportunity / A late answer to an expired probe hears once that the invitation ended (spec/probeReply.md) @throws {never} */
//@ pure
export function lawAVoidedProbeIsToldThatThePlanChanged(direct: boolean, answered: boolean, latestProbe: boolean, receiptAccepted: boolean, acceptedAt: number, endedAt: number, receivedAt: number, alreadyTold: boolean, latestIsEndNotice: boolean, voided: boolean): boolean {
  //@ ensures \result === true
  const local_1: LateProbeRoute = lateProbeRoute(direct, answered, latestProbe, receiptAccepted, acceptedAt, endedAt, receivedAt, alreadyTold, latestIsEndNotice, voided);
  return (!voided || local_1 !== "TellProbeEnded") && (!(!voided) || local_1 !== "TellPlanChanged");
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_probeReply(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
