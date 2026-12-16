import { Option, Schema } from "effect";

export const BACKEND_SHUTDOWN_CASE_ID = "LT-DEPLOY-04";

const milliseconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const readStagedShutdownReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  caseId: Schema.Literal(BACKEND_SHUTDOWN_CASE_ID),
  environment: Schema.Literal("staging"),
  backendRevision: Schema.String.check(Schema.isPattern(/^(?!0{40}$)[0-9a-f]{40}$/)),
  privateReceiptSha256: Schema.String.check(Schema.isPattern(/^(?!0{64}$)[0-9a-f]{64}$/)),
  healthStatus: Schema.Literal(503),
  healthReason: Schema.Literal("draining"),
  newWorkStatus: Schema.Literal(503),
  newWorkError: Schema.Literal("shutting_down"),
  graceMs: milliseconds,
  inFlightDrainMs: milliseconds,
  inFlightCompleted: Schema.Literal(true),
  poolsClosed: Schema.Literal(true),
  exitCode: Schema.Literal(0),
  clean: Schema.Literal(true),
})), { onExcessProperty: "error" });

export function stagedBackendShutdownReceipt(notes: string): string | undefined {
  const receipt = readStagedShutdownReceipt(notes);
  if (Option.isNone(receipt) || receipt.value.inFlightDrainMs > receipt.value.graceMs) return undefined;
  return JSON.stringify(receipt.value);
}
