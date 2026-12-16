import { describe, expect, test } from "vitest";
import { BACKEND_SHUTDOWN_CASE_ID, stagedBackendShutdownReceipt } from "./staged-backend-shutdown.ts";

const receipt = {
  caseId: BACKEND_SHUTDOWN_CASE_ID,
  environment: "staging",
  backendRevision: "a".repeat(40),
  privateReceiptSha256: "b".repeat(64),
  healthStatus: 503,
  healthReason: "draining",
  newWorkStatus: 503,
  newWorkError: "shutting_down",
  graceMs: 25_000,
  inFlightDrainMs: 350,
  inFlightCompleted: true,
  poolsClosed: true,
  exitCode: 0,
  clean: true,
};

describe("staged backend shutdown receipt hashes", () => {
  test("an all-zero placeholder revision or receipt hash is not a staged receipt", () => {
    expect(stagedBackendShutdownReceipt(JSON.stringify(receipt))).toBe(JSON.stringify(receipt));
    expect(stagedBackendShutdownReceipt(JSON.stringify({ ...receipt, backendRevision: "0".repeat(40) }))).toBeUndefined();
    expect(stagedBackendShutdownReceipt(JSON.stringify({ ...receipt, privateReceiptSha256: "0".repeat(64) }))).toBeUndefined();
  });
});
