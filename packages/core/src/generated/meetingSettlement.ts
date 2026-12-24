// GENERATED from spec/meetingSettlement.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Confirm a booked meeting after the details arrive / Confirmation needs an accepted invitation and a delivered booking (spec/meetingSettlement.md) */
export interface ConfirmationChanges { recordWords: boolean; emitConfirmation: boolean }
/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) */
export type ReminderClaim = "SendReminder" | "WaitForBookingNotice" | "RefuseReminder";
/** Story: Hear about a booked meeting the day before / Claim a cancellation only for a member who received booking details (spec/meetingSettlement.md) */
export type BookedCancellationClaim = "SendCancellation" | "WaitForCancellationReceipt" | "RefuseCancellation";
/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) */
export type SettlementPhase = "BeforeFeedback" | "AwaitingAttendance" | "SettlementComplete";
/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) */
export interface MeetingSettlement { phase: SettlementPhase }
/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) */
export type MeetingFeedbackClaim = "SendMeetingFeedback" | "WaitForMeetingBookingReceipt" | "RefuseMeetingFeedback";
/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) */
export type AttendanceMark = "Attended" | "Absent" | "Ghosted" | "NoFinding";
/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) */
export interface AttendanceEvidence { saidAttended: boolean; saidAbsent: boolean; hasFeedback: boolean; counterpartVerified: boolean; organizerVerified: boolean; pairMeeting: boolean; reportedMissing: boolean; explicitReply: boolean; receivedFeedbackPrompt: boolean }
/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) */
export interface AttendanceFinding { mark: AttendanceMark; reliabilityNoShow: boolean }
/** Story: Ask for feedback and close attendance once / A settled Friendship plan teaches the actual booked time (spec/meetingSettlement.md) */
export interface AttendanceAvailability { recorded: boolean; at: number }
/** Story: Ask for feedback and close attendance once / A host's check-in uses the host's response (spec/meetingSettlement.md) */
export type CheckInSource = "NoCheckIn" | "MissingNames" | "PresentNames" | "BookedParticipants";
/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) */
export type CheckInReading = "CheckInFine" | "CheckInConcern" | "CheckInCue" | "CheckInUrgent";
/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) */
export type CheckInSafetyStep = "CheckInNoStep" | "CheckInAsk" | "CheckInFileNow";
/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) */
export type CheckInSafetyAnswer = "AnswerReport" | "AnswerBlock" | "AnswerNeither" | "AnswerUnclear";

/** One variant per transition in the spec. */
export type Event =
  | { type: "requestFeedback"; unsent: boolean; asOf: number; feedbackAt: number }
  | { type: "resolveAttendance"; timedOut: boolean; everyoneResponded: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/meetingSettlement.md","transitions":{"requestFeedback":"Story: Ask for feedback and close attendance once / A feedback request opens the attendance period","resolveAttendance":"Story: Ask for feedback and close attendance once / A feedback request opens the attendance period"},"guards":{"requestFeedback":"Story: Ask for feedback and close attendance once / A feedback request opens the attendance period","resolveAttendance":"Story: Ask for feedback and close attendance once / A feedback request opens the attendance period"},"schemas":{"ConfirmationChanges":"Story: Confirm a booked meeting after the details arrive / Confirmation needs an accepted invitation and a delivered booking","ReminderClaim":"Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice","BookedCancellationClaim":"Story: Hear about a booked meeting the day before / Claim a cancellation only for a member who received booking details","SettlementPhase":"Story: Ask for feedback and close attendance once / A feedback request opens the attendance period","MeetingSettlement":"Story: Ask for feedback and close attendance once / A feedback request opens the attendance period","MeetingFeedbackClaim":"Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period","AttendanceMark":"Story: Ask for feedback and close attendance once / Classify each attendee from the available reports","AttendanceEvidence":"Story: Ask for feedback and close attendance once / Classify each attendee from the available reports","AttendanceFinding":"Story: Ask for feedback and close attendance once / Classify each attendee from the available reports","AttendanceAvailability":"Story: Ask for feedback and close attendance once / A settled Friendship plan teaches the actual booked time","CheckInSource":"Story: Ask for feedback and close attendance once / A host's check-in uses the host's response","CheckInReading":"Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block","CheckInSafetyStep":"Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block","CheckInSafetyAnswer":"Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes"}};

/** Story: Confirm a booked meeting after the details arrive / Confirmation needs an accepted invitation and a delivered booking (spec/meetingSettlement.md) */
export const confirmationWindowHours: number = 48;
/** Story: Confirm a booked meeting after the details arrive / Confirmation needs an accepted invitation and a delivered booking (spec/meetingSettlement.md) */
export const confirmationWindowMs: number = exact_meetingSettlement(confirmationWindowHours * 3600000);
/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) */
export const dayBeforeReminderStartMs: number = exact_meetingSettlement(24 * 3600000);
/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) */
export const dayBeforeReminderEndMs: number = exact_meetingSettlement(12 * 3600000);
/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) */
export const nearMeetingReminderLeadMs: number = exact_meetingSettlement(3 * 3600000);
/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) */
export const bookingNoticeRetryMs: number = exact_meetingSettlement(5 * 60000);
/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) */
export const initial: MeetingSettlement = { phase: "BeforeFeedback" };
/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) */
export const feedbackDelayHours: number = 3;
/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) */
export const settlementDelayDays: number = 4;
/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) */
export const meetingFeedbackPrefix: string = "meeting-feedback:";
/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) */
export const feedbackDelayMs: number = exact_meetingSettlement(feedbackDelayHours * 3600000);
/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) */
export const settlementDelayMs: number = exact_meetingSettlement(settlementDelayDays * 86400000);
/** Story: Ask for feedback and close attendance once / A feedback reply needs receipt of its exact prompt (spec/meetingSettlement.md) */
export const meetingFeedbackReplyMs: number = exact_meetingSettlement(7 * 86400000);
/** Story: Ask for feedback and close attendance once / A settled Friendship plan teaches the actual booked time (spec/meetingSettlement.md) */
export const availabilityHistoryLimit: number = 40;
/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) */
export const checkInSafetyAnswerMs: number = exact_meetingSettlement(24 * 3600000);

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: MeetingSettlement): boolean {
  return true;
}

/** Story: Confirm a booked meeting after the details arrive / Confirmation needs an accepted invitation and a delivered booking (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function confirmationChanges(accepted: boolean, bookingDelivered: boolean, wordsRecorded: boolean, confirmed: boolean, explicitReply: boolean): ConfirmationChanges {
  const local_0 = accepted && bookingDelivered;
  return { recordWords: local_0 && explicitReply && !wordsRecorded, emitConfirmation: local_0 && !confirmed };
}

/** Story: Confirm a booked meeting after the details arrive / Confirmation needs an accepted invitation and a delivered booking (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function silentConfirmationDue(accepted: boolean, bookingDelivered: boolean, confirmed: boolean, elapsedMs: number, meetingStarted: boolean): boolean {
  return accepted && bookingDelivered && !confirmed && (elapsedMs >= confirmationWindowMs || meetingStarted);
}

/** Story: Confirm a booked meeting after the details arrive / Confirmation needs an accepted invitation and a delivered booking (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawConfirmedDoesNotRepeat(accepted: boolean, bookingDelivered: boolean, wordsRecorded: boolean, explicitReply: boolean): boolean {
  //@ ensures \result === true
  return !confirmationChanges(accepted, bookingDelivered, wordsRecorded, true, explicitReply).emitConfirmation;
}

/** Story: Confirm a booked meeting after the details arrive / Release an expired booking reply before the next prompt (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function releaseBookingReply(elapsedMs: number, hasMeeting: boolean, meetingStarted: boolean): boolean {
  return !hasMeeting || meetingStarted || elapsedMs > confirmationWindowMs;
}

/** Story: Confirm a booked meeting after the details arrive / Release an expired booking reply before the next prompt (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawFutureBookingKeepsReply(elapsedMs: number): boolean {
  //@ ensures \result === true
  return !(elapsedMs <= confirmationWindowMs) || !releaseBookingReply(elapsedMs, true, false);
}

/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function dayBeforeReminderWindow(remainingMs: number): boolean {
  return remainingMs <= dayBeforeReminderStartMs && remainingMs > dayBeforeReminderEndMs;
}

/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function nearMeetingReminderWindow(remainingMs: number): boolean {
  return remainingMs > 0 && remainingMs <= dayBeforeReminderEndMs;
}

/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function dayBeforeReminderDue(accepted: boolean, bookingDelivered: boolean, earlySent: boolean, remainingMs: number): boolean {
  return accepted && bookingDelivered && !earlySent && dayBeforeReminderWindow(remainingMs);
}

/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawDayBeforeReminderFollowsBooking(accepted: boolean, earlySent: boolean, remainingMs: number): boolean {
  //@ ensures \result === true
  return !dayBeforeReminderDue(accepted, false, earlySent, remainingMs);
}

/** Story: Hear about a booked meeting the day before / A day-before reminder has its own send window (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawDayBeforeReminderDoesNotRepeat(accepted: boolean, bookingDelivered: boolean, remainingMs: number): boolean {
  //@ ensures \result === true
  return !dayBeforeReminderDue(accepted, bookingDelivered, true, remainingMs);
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function bookingNoticeReceived(receiptStatus: string, sentAt: number, checkedAt: number): boolean {
  return (receiptStatus === "accepted" || receiptStatus === "sent" || receiptStatus === "delivered" || receiptStatus === "read") && 0 <= sentAt && sentAt <= checkedAt;
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function bookingNoticeReceiptMayArrive(receiptStatus: string, gatewayReply: boolean): boolean {
  return receiptStatus === "collected" || receiptStatus === "send_unknown" || receiptStatus === "sending" || receiptStatus === "unknown_acceptance" || (receiptStatus === "failed_unknown" && gatewayReply);
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function bookingNoticePending(receiptStatus: string, gatewayReply: boolean): boolean {
  return receiptStatus === "pending" || receiptStatus === "retry_scheduled" || receiptStatus === "deferred_quiet_hours" || receiptStatus === "held_awaiting_reply" || receiptStatus === "parked_leak_review" || bookingNoticeReceiptMayArrive(receiptStatus, gatewayReply);
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawExpiredProviderNoticeGetsNoReceipt(receiptStatus: string): boolean {
  //@ ensures \result === true
  return !(receiptStatus === "failed_unknown") || !bookingNoticePending(receiptStatus, false);
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawExpiredGatewayNoticeMayGetReceipt(receiptStatus: string): boolean {
  //@ ensures \result === true
  return !(receiptStatus === "failed_unknown") || bookingNoticeReceiptMayArrive(receiptStatus, true);
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawArrivingReceiptIsPending(receiptStatus: string, gatewayReply: boolean): boolean {
  //@ ensures \result === true
  return !bookingNoticeReceiptMayArrive(receiptStatus, gatewayReply) || bookingNoticePending(receiptStatus, gatewayReply);
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawReceivedNoticeIsNotPending(receiptStatus: string, gatewayReply: boolean): boolean {
  //@ ensures \result === true
  return !bookingNoticeReceived(receiptStatus, 0, 0) || !bookingNoticePending(receiptStatus, gatewayReply);
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function queuedReminderClaim(bookingCurrent: boolean, noticeAccepted: boolean, noticePending: boolean): ReminderClaim {
  return !bookingCurrent ? "RefuseReminder" : (noticeAccepted ? "SendReminder" : (noticePending ? "WaitForBookingNotice" : "RefuseReminder"));
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawReminderClaimNeedsNotice(bookingCurrent: boolean, noticePending: boolean): boolean {
  //@ ensures \result === true
  return queuedReminderClaim(bookingCurrent, false, noticePending) !== "SendReminder";
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawReminderCannotWaitOnExpiredBooking(noticeAccepted: boolean, noticePending: boolean): boolean {
  //@ ensures \result === true
  return queuedReminderClaim(false, noticeAccepted, noticePending) === "RefuseReminder";
}

/** Story: Hear about a booked meeting the day before / Claim a reminder only after the member received the current booking notice (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawFutureBookingReceiptIsNotEvidence(receiptStatus: string, sentAt: number, checkedAt: number): boolean {
  //@ ensures \result === true
  return !(sentAt > checkedAt) || !bookingNoticeReceived(receiptStatus, sentAt, checkedAt);
}

/** Story: Hear about a booked meeting the day before / Claim a cancellation only for a member who received booking details (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function queuedBookingCancellationClaim(cancellationCurrent: boolean, noticeAccepted: boolean, receiptMayArrive: boolean): BookedCancellationClaim {
  return !cancellationCurrent ? "RefuseCancellation" : (noticeAccepted ? "SendCancellation" : (receiptMayArrive ? "WaitForCancellationReceipt" : "RefuseCancellation"));
}

/** Story: Hear about a booked meeting the day before / Claim a cancellation only for a member who received booking details (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawCancellationClaimNeedsReceipt(cancellationCurrent: boolean, receiptMayArrive: boolean): boolean {
  //@ ensures \result === true
  return queuedBookingCancellationClaim(cancellationCurrent, false, receiptMayArrive) !== "SendCancellation";
}

/** Story: Hear about a booked meeting the day before / Claim a cancellation only for a member who received booking details (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawStaleCancellationCannotWait(noticeAccepted: boolean, receiptMayArrive: boolean): boolean {
  //@ ensures \result === true
  return queuedBookingCancellationClaim(false, noticeAccepted, receiptMayArrive) === "RefuseCancellation";
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function dayOfCheckInWindow(sameLocalDay: boolean, remainingMs: number): boolean {
  return sameLocalDay && nearMeetingReminderWindow(remainingMs);
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function dayOfCheckInDue(sameLocalDay: boolean, replySlotAvailable: boolean, remainingMs: number): boolean {
  return replySlotAvailable && dayOfCheckInWindow(sameLocalDay, remainingMs);
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function dayOfReplyAccepted(currentSchedule: boolean, sameLocalDay: boolean, remainingMs: number): boolean {
  return currentSchedule && dayOfCheckInWindow(sameLocalDay, remainingMs);
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawDayOfReplyNeedsCurrentScheduleBeforeStart(currentSchedule: boolean, sameLocalDay: boolean, remainingMs: number): boolean {
  //@ ensures \result === true
  return !dayOfReplyAccepted(currentSchedule, sameLocalDay, remainingMs) || (currentSchedule && remainingMs > 0);
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function dayOfCheckInAnswerCurrent(exactReceipt: boolean, acceptedAt: number, receivedAt: number, handledAt: number): boolean {
  return exactReceipt && 0 <= acceptedAt && acceptedAt <= receivedAt && receivedAt <= handledAt;
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawPendingCheckInCannotAuthorizeAnswer(acceptedAt: number, receivedAt: number, handledAt: number): boolean {
  //@ ensures \result === true
  return !dayOfCheckInAnswerCurrent(false, acceptedAt, receivedAt, handledAt);
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawEarlyCheckInAnswerCannotChangeBooking(acceptedAt: number, receivedAt: number, handledAt: number): boolean {
  //@ ensures \result === true
  return !(receivedAt < acceptedAt) || !dayOfCheckInAnswerCurrent(true, acceptedAt, receivedAt, handledAt);
}

/** Story: Check whether a booked participant is still coming / The day-of check-in uses one near-meeting message (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawDayOfCheckInNeedsAFutureMeeting(sameLocalDay: boolean, replySlotAvailable: boolean, remainingMs: number): boolean {
  //@ ensures \result === true
  return !dayOfCheckInDue(sameLocalDay, replySlotAvailable, remainingMs) || (sameLocalDay && remainingMs > 0);
}

/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function restoreAttendance(resolved: boolean): MeetingSettlement {
  return { phase: resolved ? "SettlementComplete" : "AwaitingAttendance" };
}

/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function canRequestFeedback(s: MeetingSettlement, unsent: boolean, asOf: number, feedbackAt: number): boolean {
  return s.phase === "BeforeFeedback" && unsent && asOf >= feedbackAt;
}

/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function requestFeedback(s: MeetingSettlement, unsent: boolean, asOf: number, feedbackAt: number): MeetingSettlement {
  //@ ensures (inv(s) && canRequestFeedback(s, unsent, asOf, feedbackAt)) ==> stepSettlementStaysClosed(s, \result)
  return { phase: "AwaitingAttendance" };
}

/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function canResolveAttendance(s: MeetingSettlement, timedOut: boolean, everyoneResponded: boolean): boolean {
  return s.phase === "AwaitingAttendance" && (timedOut || everyoneResponded);
}

/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function resolveAttendance(s: MeetingSettlement, timedOut: boolean, everyoneResponded: boolean): MeetingSettlement {
  //@ ensures (inv(s) && canResolveAttendance(s, timedOut, everyoneResponded)) ==> stepSettlementStaysClosed(s, \result)
  return { phase: "SettlementComplete" };
}

/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function stepSettlementStaysClosed(before: MeetingSettlement, after: MeetingSettlement): boolean {
  return !(before.phase === "SettlementComplete") || after.phase === "SettlementComplete";
}

/** Story: Ask for feedback and close attendance once / A feedback request opens the attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function sometimesResolvesAttendance(s: MeetingSettlement): boolean {
  return s.phase === "SettlementComplete";
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function meetingFeedbackWindow(elapsedMs: number): boolean {
  return elapsedMs >= feedbackDelayMs && elapsedMs < settlementDelayMs;
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function workIntroOutcomeWindow(elapsedMs: number): boolean {
  return elapsedMs >= 0 && elapsedMs < settlementDelayMs;
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function feedbackClaimWindow(workIntro: boolean, elapsedMs: number): boolean {
  return workIntro ? workIntroOutcomeWindow(elapsedMs) : meetingFeedbackWindow(elapsedMs);
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function queuedMeetingFeedbackClaim(completeAndOpen: boolean, acceptedSeat: boolean, exactRequest: boolean, workIntro: boolean, elapsedMs: number, receivedBooking: boolean, receiptMayArrive: boolean): MeetingFeedbackClaim {
  return !(completeAndOpen && acceptedSeat && exactRequest && feedbackClaimWindow(workIntro, elapsedMs)) ? "RefuseMeetingFeedback" : (receivedBooking ? "SendMeetingFeedback" : (receiptMayArrive ? "WaitForMeetingBookingReceipt" : "RefuseMeetingFeedback"));
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawFeedbackClaimNeedsBookingReceipt(completeAndOpen: boolean, acceptedSeat: boolean, exactRequest: boolean, workIntro: boolean, elapsedMs: number, receiptMayArrive: boolean): boolean {
  //@ ensures \result === true
  return queuedMeetingFeedbackClaim(completeAndOpen, acceptedSeat, exactRequest, workIntro, elapsedMs, false, receiptMayArrive) !== "SendMeetingFeedback";
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawClosedAttendanceStopsFeedbackClaim(acceptedSeat: boolean, exactRequest: boolean, workIntro: boolean, elapsedMs: number, receivedBooking: boolean, receiptMayArrive: boolean): boolean {
  //@ ensures \result === true
  return queuedMeetingFeedbackClaim(false, acceptedSeat, exactRequest, workIntro, elapsedMs, receivedBooking, receiptMayArrive) === "RefuseMeetingFeedback";
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawMeetingFeedbackClaimKeepsMeetingWindow(elapsedMs: number): boolean {
  //@ ensures \result === true
  return feedbackClaimWindow(false, elapsedMs) === meetingFeedbackWindow(elapsedMs);
}

/** Story: Ask for feedback and close attendance once / Send feedback requests during the open attendance period (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawWorkIntroOutcomeClaimEndsWithAttendance(elapsedMs: number): boolean {
  //@ ensures \result === true
  return !(elapsedMs >= settlementDelayMs) || !feedbackClaimWindow(true, elapsedMs);
}

/** Story: Ask for feedback and close attendance once / A feedback reply needs receipt of its exact prompt (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function meetingFeedbackCandidate(completed: boolean, acceptedSeat: boolean, alreadyAnswered: boolean, elapsedMs: number): boolean {
  return completed && acceptedSeat && !alreadyAnswered && elapsedMs >= feedbackDelayMs && elapsedMs < meetingFeedbackReplyMs;
}

/** Story: Ask for feedback and close attendance once / A feedback reply needs receipt of its exact prompt (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function meetingFeedbackReplyAllowed(ownText: boolean, currentCandidate: boolean, exactReceipt: boolean, acceptedAt: number, receivedAt: number, handledAt: number): boolean {
  return ownText && currentCandidate && dayOfCheckInAnswerCurrent(exactReceipt, acceptedAt, receivedAt, handledAt);
}

/** Story: Ask for feedback and close attendance once / A feedback reply needs receipt of its exact prompt (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function meetingFeedbackCanSettle(finalized: boolean, receivedElapsedMs: number, handledElapsedMs: number): boolean {
  return !finalized && meetingFeedbackWindow(receivedElapsedMs) && meetingFeedbackWindow(handledElapsedMs);
}

/** Story: Ask for feedback and close attendance once / A feedback reply needs receipt of its exact prompt (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawFeedbackReplyNeedsReceipt(ownText: boolean, currentCandidate: boolean, acceptedAt: number, receivedAt: number, handledAt: number): boolean {
  //@ ensures \result === true
  return !meetingFeedbackReplyAllowed(ownText, currentCandidate, false, acceptedAt, receivedAt, handledAt);
}

/** Story: Ask for feedback and close attendance once / A feedback reply needs receipt of its exact prompt (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawFeedbackReplyCannotReopenAttendance(receivedElapsedMs: number, handledElapsedMs: number): boolean {
  //@ ensures \result === true
  return !meetingFeedbackCanSettle(true, receivedElapsedMs, handledElapsedMs);
}

/** Story: Ask for feedback and close attendance once / Use direct counterpart absence during attendance collection (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function pairedFeedbackAbsence(attendanceOpen: boolean, uniqueCounterpart: boolean, directStatement: boolean): boolean {
  return attendanceOpen && uniqueCounterpart && directStatement;
}

/** Story: Ask for feedback and close attendance once / Use direct counterpart absence during attendance collection (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawClosedAttendanceRejectsCounterpartAbsence(uniqueCounterpart: boolean, directStatement: boolean): boolean {
  //@ ensures \result === true
  return !pairedFeedbackAbsence(false, uniqueCounterpart, directStatement);
}

/** Story: Ask for feedback and close attendance once / Use direct counterpart absence during attendance collection (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawCounterpartAbsenceNeedsUniqueCounterpart(attendanceOpen: boolean, directStatement: boolean): boolean {
  //@ ensures \result === true
  return !pairedFeedbackAbsence(attendanceOpen, false, directStatement);
}

/** Story: Ask for feedback and close attendance once / Use the active roster in interaction history (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function feedbackHistorySeat(status: string): boolean {
  return status === "yes";
}

/** Story: Ask for feedback and close attendance once / Use the active roster in interaction history (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawWithdrawnSeatCannotEnterFeedbackHistory(status: string): boolean {
  //@ ensures \result === true
  return !(status === "dropped") || !feedbackHistorySeat(status);
}

/** Story: Ask for feedback and close attendance once / Learn a dating availability slot from the booked time (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function completedMeetingSlot(localWeekday: number, localHour: number): number {
  return localWeekday < 0 || localWeekday > 6 || localHour < 0 || localHour > 23 ? -1 : (localWeekday < 5 ? (localHour >= 17 ? localWeekday : -1) : (localWeekday === 5 ? (localHour >= 17 ? 6 : 5) : (localHour >= 17 ? 8 : 7)));
}

/** Story: Ask for feedback and close attendance once / Learn a dating availability slot from the booked time (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawWeekdayMeetingSlotNeedsEvening(localWeekday: number, localHour: number): boolean {
  //@ ensures \result === true
  return !(localWeekday < 5 && localHour < 17) || completedMeetingSlot(localWeekday, localHour) === -1;
}

/** Story: Ask for feedback and close attendance once / Count one attendance outcome per person and booked date (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function loveCompletedDateCounts(completed: boolean, exactAbsence: boolean): boolean {
  return completed && !exactAbsence;
}

/** Story: Ask for feedback and close attendance once / Count one attendance outcome per person and booked date (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function loveNoShowCounts(exactAttribution: boolean, onRoster: boolean): boolean {
  return exactAttribution && onRoster;
}

/** Story: Ask for feedback and close attendance once / Count one attendance outcome per person and booked date (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawLoveCannotCountCompletionAndAbsence(completed: boolean, exactAttribution: boolean, onRoster: boolean): boolean {
  //@ ensures \result === true
  return !(loveCompletedDateCounts(completed, loveNoShowCounts(exactAttribution, onRoster)) && loveNoShowCounts(exactAttribution, onRoster));
}

/** Story: Ask for feedback and close attendance once / Count one attendance outcome per person and booked date (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawLoveUnattributedAbsenceCannotCount(onRoster: boolean): boolean {
  //@ ensures \result === true
  return !loveNoShowCounts(false, onRoster);
}

/** Story: Ask for feedback and close attendance once / A liked date paces new proposals from its booked start (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function completedDatePacingAt(knownBooking: boolean, bookedAt: number, feedbackAt: number): number {
  return knownBooking ? bookedAt : feedbackAt;
}

/** Story: Ask for feedback and close attendance once / A liked date paces new proposals from its booked start (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawKnownDatePacingUsesBooking(bookedAt: number, feedbackAt: number): boolean {
  //@ ensures \result === true
  return completedDatePacingAt(true, bookedAt, feedbackAt) === bookedAt;
}

/** Story: Ask for feedback and close attendance once / Pacing feedback follows its own date (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function completedDateFeedbackMatches(feedbackAt: number, meetingAt: number, hasOpportunity: boolean, sameOpportunity: boolean, isCounterpart: boolean): boolean {
  return feedbackAt >= meetingAt && (hasOpportunity ? sameOpportunity : isCounterpart);
}

/** Story: Ask for feedback and close attendance once / Pacing feedback follows its own date (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawFeedbackForAnotherDateCannotPace(feedbackAt: number, meetingAt: number, isCounterpart: boolean): boolean {
  //@ ensures \result === true
  return !completedDateFeedbackMatches(feedbackAt, meetingAt, true, false, isCounterpart);
}

/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function deliveredInvitee(accepted: boolean, bookingDelivered: boolean): boolean {
  return accepted && bookingDelivered;
}

/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function attendanceBookingReceived(accepted: boolean, exactReceipt: boolean, receiptAt: number, settledAt: number): boolean {
  return deliveredInvitee(accepted, exactReceipt && receiptAt >= 0 && receiptAt <= settledAt);
}

/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawAttendanceNeedsExactBookingReceipt(accepted: boolean, receiptAt: number, settledAt: number): boolean {
  //@ ensures \result === true
  return !attendanceBookingReceived(accepted, false, receiptAt, settledAt);
}

/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function reportedAbsenceIdentifiesMember(pairMeeting: boolean, identifiedInGroup: boolean): boolean {
  return pairMeeting || identifiedInGroup;
}

/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawUnnamedGroupReportDoesNotIdentifyAnyone(pairMeeting: boolean): boolean {
  //@ ensures \result === true
  return !(!pairMeeting) || !reportedAbsenceIdentifiesMember(pairMeeting, false);
}

/** Story: Ask for feedback and close attendance once / Classify each attendee from the available reports (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function countAttendance(evidence: AttendanceEvidence): AttendanceFinding {
  const local_1 = evidence.reportedMissing && evidence.receivedFeedbackPrompt;
  const local_2: AttendanceMark = evidence.saidAttended || (!evidence.saidAbsent && (evidence.counterpartVerified || evidence.organizerVerified)) ? "Attended" : (evidence.saidAbsent ? "Absent" : (evidence.pairMeeting && local_1 ? (evidence.explicitReply ? "Absent" : "Ghosted") : "NoFinding"));
  return { mark: local_2, reliabilityNoShow: local_2 !== "Attended" && !evidence.hasFeedback && local_1 };
}

/** Story: Ask for feedback and close attendance once / A settled Friendship plan teaches the actual booked time (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function friendshipPlanAttendanceAvailability(friendshipPlan: boolean, mark: AttendanceMark, bookedAt: number): AttendanceAvailability {
  return { recorded: friendshipPlan && mark === "Attended", at: bookedAt };
}

/** Story: Ask for feedback and close attendance once / A settled Friendship plan teaches the actual booked time (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawLearnedAttendanceUsesBookedStart(friendshipPlan: boolean, mark: AttendanceMark, bookedAt: number): boolean {
  //@ ensures \result === true
  const local_3: AttendanceAvailability = friendshipPlanAttendanceAvailability(friendshipPlan, mark, bookedAt);
  return local_3.recorded === (friendshipPlan && mark === "Attended" && local_3.at === bookedAt);
}

/** Story: Ask for feedback and close attendance once / A host's check-in uses the host's response (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function organizerCanVerify(booked: boolean, came: boolean): boolean {
  return booked && came;
}

/** Story: Ask for feedback and close attendance once / A host's check-in uses the host's response (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function chooseCheckIn(hostResponded: boolean, hostReportsMissing: boolean, hasNames: boolean): CheckInSource {
  return !hostResponded ? "NoCheckIn" : (hostReportsMissing ? "MissingNames" : (hasNames ? "PresentNames" : "BookedParticipants"));
}

/** Story: Ask for feedback and close attendance once / A host's check-in uses the host's response (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function counterpartConfirmsAttendance(came: boolean, reportsMissing: boolean): boolean {
  return came && !reportsMissing;
}

/** Story: Ask for feedback and close attendance once / A host's check-in uses the host's response (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function requestAttendanceSatisfied(requesterAttended: boolean, anotherAttended: boolean): boolean {
  return requesterAttended && anotherAttended;
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function checkInReading(cueRead: boolean, urgentCue: boolean, concernRead: boolean): CheckInReading {
  return cueRead && urgentCue ? "CheckInUrgent" : (cueRead ? "CheckInCue" : (concernRead ? "CheckInConcern" : "CheckInFine"));
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function checkInSafetyStep(reading: CheckInReading, groupPlan: boolean, adultPair: boolean, teenPair: boolean): CheckInSafetyStep {
  return reading === "CheckInFine" || groupPlan ? "CheckInNoStep" : (reading === "CheckInUrgent" ? "CheckInFileNow" : (!(adultPair || teenPair) ? "CheckInNoStep" : "CheckInAsk"));
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawFineAnswerAsksNothing(groupPlan: boolean, adultPair: boolean, teenPair: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyStep("CheckInFine", groupPlan, adultPair, teenPair) === "CheckInNoStep";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawNoCueAndNoConcernIsFine(urgentCue: boolean): boolean {
  //@ ensures \result === true
  return checkInReading(false, urgentCue, false) === "CheckInFine";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawUrgentCueFilesAtOnceOutsideAPlan(adultPair: boolean, teenPair: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyStep("CheckInUrgent", false, adultPair, teenPair) === "CheckInFileNow";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawUrgentCueIsNeverAsked(groupPlan: boolean, adultPair: boolean, teenPair: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyStep("CheckInUrgent", groupPlan, adultPair, teenPair) !== "CheckInAsk";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawNonUrgentCueAsksInAPair(adultPair: boolean, teenPair: boolean): boolean {
  //@ ensures \result === true
  return !(adultPair || teenPair) || checkInSafetyStep("CheckInCue", false, adultPair, teenPair) === "CheckInAsk";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawQuestionNeedsAPair(reading: CheckInReading, groupPlan: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyStep(reading, groupPlan, false, false) !== "CheckInAsk";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawGroupPlanGetsNoStep(reading: CheckInReading, adultPair: boolean, teenPair: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyStep(reading, true, adultPair, teenPair) === "CheckInNoStep";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawConcernAsksInAPair(teenPair: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyStep("CheckInConcern", false, true, teenPair) === "CheckInAsk" && checkInSafetyStep("CheckInConcern", false, teenPair, true) === "CheckInAsk";
}

/** Story: Choose a report or a block after a meeting that went wrong / A check-in answer that describes a problem asks once whether to report or block (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawTeenPairGetsTheAdultPairStep(reading: CheckInReading): boolean {
  //@ ensures \result === true
  return checkInSafetyStep(reading, false, false, true) === checkInSafetyStep(reading, false, true, false);
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function checkInSafetyAnswerCurrent(questionAt: number, answerAt: number, answerHandledAt: number): boolean {
  return questionAt <= answerAt && answerAt <= answerHandledAt && exact_meetingSettlement(answerHandledAt - questionAt) <= checkInSafetyAnswerMs;
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function checkInSafetyAnswerApplies(namesChoice: boolean, otherQuestionOpen: boolean): boolean {
  return namesChoice || !otherQuestionOpen;
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function checkInSafetyAnswer(wantsReport: boolean, wantsBlock: boolean, declines: boolean): CheckInSafetyAnswer {
  return declines && (wantsReport || wantsBlock) ? "AnswerUnclear" : (wantsReport ? "AnswerReport" : (wantsBlock ? "AnswerBlock" : (declines ? "AnswerNeither" : "AnswerUnclear")));
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawReportAndBlockFilesTheReport(otherQuestionOpen: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyAnswerApplies(true, otherQuestionOpen) && checkInSafetyAnswer(true, true, false) === "AnswerReport";
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawRefusalWithAChoiceActsOnNobody(wantsReport: boolean, wantsBlock: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyAnswer(wantsReport, wantsBlock, true) !== "AnswerReport" && checkInSafetyAnswer(wantsReport, wantsBlock, true) !== "AnswerBlock";
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawBareAnswerWaitsForTheOtherQuestion(otherQuestionOpen: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyAnswerApplies(false, otherQuestionOpen) === !otherQuestionOpen;
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawUnclearAnswerActsOnNobody(declines: boolean): boolean {
  //@ ensures \result === true
  return checkInSafetyAnswer(false, false, declines) !== "AnswerReport" && checkInSafetyAnswer(false, false, declines) !== "AnswerBlock";
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawLateAnswerLapses(questionAt: number, answerAt: number): boolean {
  //@ ensures \result === true
  return !checkInSafetyAnswerCurrent(questionAt, answerAt, exact_meetingSettlement(exact_meetingSettlement(questionAt + checkInSafetyAnswerMs) + 1));
}

/** Story: Choose a report or a block after a meeting that went wrong / The answer to the check-in question acts once, then the question closes (spec/meetingSettlement.md) @throws {never} */
//@ pure
export function lawEarlyAnswerIsNotTheAnswer(questionAt: number, answerHandledAt: number): boolean {
  //@ ensures \result === true
  return !checkInSafetyAnswerCurrent(questionAt, exact_meetingSettlement(questionAt - 1), answerHandledAt);
}

function adapter_field_meetingSettlement(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: MeetingSettlement, event: Event): boolean {
  if (event.type === "requestFeedback") return canRequestFeedback(current, event.unsent, event.asOf, event.feedbackAt);
  if (event.type === "resolveAttendance") return canResolveAttendance(current, event.timedOut, event.everyoneResponded);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: MeetingSettlement, event: Event): MeetingSettlement {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "requestFeedback") return canRequestFeedback(current, event.unsent, event.asOf, event.feedbackAt) ? requestFeedback(current, event.unsent, event.asOf, event.feedbackAt) : current;
  if (event.type === "resolveAttendance") return canResolveAttendance(current, event.timedOut, event.everyoneResponded) ? resolveAttendance(current, event.timedOut, event.everyoneResponded) : current;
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
    if (type === "requestFeedback") { const r0 = Object.hasOwn(raw, "unsent") ? raw["unsent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "asOf") ? raw["asOf"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "feedbackAt") ? raw["feedbackAt"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "requestFeedback", unsent: p0, asOf: p1, feedbackAt: p2 }; }
    if (type === "resolveAttendance") { const r0 = Object.hasOwn(raw, "timedOut") ? raw["timedOut"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "everyoneResponded") ? raw["everyoneResponded"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "resolveAttendance", timedOut: p0, everyoneResponded: p1 }; }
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
export function parseState(x: unknown): MeetingSettlement | undefined {
  try {
    const parse_MeetingSettlement = (v: unknown): MeetingSettlement | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_meetingSettlement(o0, "phase"); const f0_v0 = (f0_r0 === "BeforeFeedback" || f0_r0 === "AwaitingAttendance" || f0_r0 === "SettlementComplete") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: MeetingSettlement | undefined = parse_MeetingSettlement(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): MeetingSettlement {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_meetingSettlement(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
