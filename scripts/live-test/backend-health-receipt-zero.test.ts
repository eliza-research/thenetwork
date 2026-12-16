import { describe, expect, test } from "vitest";
import { stagedBackendHealthReceipt } from "./backend-health-receipt.ts";

const receipt = {
  backendRevision: "cebba".repeat(8),
  privateReceiptSha256: "abdf".repeat(16),
  environment: "staging",
  sameBuildHeader: true,
  healthyStatus: 200,
  databaseFault: { status: 503, reason: "database", recovery: 200 },
  lateTickFault: { status: 503, reason: "tick_late", recovery: 200 },
};

describe("staged backend health receipt hashes", () => {
  test("an all-zero placeholder revision or receipt hash is not a staged receipt", () => {
    expect(stagedBackendHealthReceipt(JSON.stringify(receipt))).toBe(JSON.stringify(receipt));
    expect(stagedBackendHealthReceipt(JSON.stringify({ ...receipt, backendRevision: "0".repeat(40) }))).toBeUndefined();
    expect(stagedBackendHealthReceipt(JSON.stringify({ ...receipt, privateReceiptSha256: "0".repeat(64) }))).toBeUndefined();
  });
});
