import { Schema } from "effect";

function pressureObservation(reason: "platform_review_overdue" | "platform_line_restricted") {
  return Schema.Struct({
    pressureStatus: Schema.Literal(200),
    paused: Schema.Literal(true),
    pauseReason: Schema.Literal(reason),
    pauseEvent: Schema.Literal("queue_pressure_paused"),
    daemonTickSkipped: Schema.Literal(true),
    manualTickSkipReason: Schema.Literal("platform_queue_pressure_paused"),
    intakePausedStatus: Schema.Literal(403),
    heldOpenReviews: Schema.Literal(16),
    pausedAfterClearance: Schema.Literal(true),
    resumedOpenReviews: Schema.Literal(15),
    resumeEvent: Schema.Literal("queue_pressure_resumed"),
    pausedAfterResume: Schema.Literal(false),
  });
}

const readStagedQueuePressureReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  verificationPhase: Schema.Literal(3),
  marketingRevision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  privateReceiptSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  overdueReview: pressureObservation("platform_review_overdue"),
  restrictedLine: pressureObservation("platform_line_restricted"),
  intakeResumedStatus: Schema.Literal(200),
  spendCentsWhilePaused: Schema.Literal(0),
  deliveriesWhilePaused: Schema.Literal(0),
})), { onExcessProperty: "error" });

export function stagedMarketingQueuePressureReceipt(notes: string): string | undefined {
  try {
    return JSON.stringify(readStagedQueuePressureReceipt(notes));
  } catch {
    return undefined;
  }
}
