import { Option, Schema } from "effect";

export const BACKEND_HEALTH_CASE_ID = "LT-DEPLOY-03";
export const BACKEND_HEALTH_TESTS = {
  "deploy/backend/backend.test.ts": [
    "migrates on boot, serves /healthz and /api/app per site host, refuses spoofed edges, drains real HTTP work on SIGTERM",
  ],
  "deploy/backend/backend-timing-config.integration.test.ts": [
    "health uses completed ticks when a peer holds the runtime lock",
  ],
} as const;

const readStagedBackendHealthReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  backendRevision: Schema.String.check(Schema.isPattern(/^(?!0{40}$)[0-9a-f]{40}$/)),
  privateReceiptSha256: Schema.String.check(Schema.isPattern(/^(?!0{64}$)[0-9a-f]{64}$/)),
  environment: Schema.Literal("staging"),
  sameBuildHeader: Schema.Literal(true),
  healthyStatus: Schema.Literal(200),
  databaseFault: Schema.Struct({ status: Schema.Literal(503), reason: Schema.Literal("database"), recovery: Schema.Literal(200) }),
  lateTickFault: Schema.Struct({ status: Schema.Literal(503), reason: Schema.Literal("tick_late"), recovery: Schema.Literal(200) }),
})), { onExcessProperty: "error" });

export function stagedBackendHealthReceipt(notes: string): string | undefined {
  const result = readStagedBackendHealthReceipt(notes);
  return Option.isSome(result) ? JSON.stringify(result.value) : undefined;
}
