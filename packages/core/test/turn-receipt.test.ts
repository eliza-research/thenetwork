// spec/turnReceipt.md, "Story: Record the gateway's delivery result once"
// spec/turnReceiptJourney.md, "Story: Keep a single delivery result for a collected reply"
import { describe, expect, test } from "vitest";
import {
  lawAccountBoundReceiptNeedsHistory,
  lawReceiptRequiresExactOrder,
  noHistoryAllowed,
  receiptAccepted,
  receiptFinal,
  receiptMessageStatus,
  receiptReplyIdsMatch,
} from "../src/generated/turnReceipt.ts";
import {
  alwaysReplyStatusMatchesReceipt,
  initial as initialJourney,
  step as stepJourney,
  stepAStoredFinalReportStays,
  type DeliveryReport,
} from "../src/generated/turnReceiptJourney.ts";
import { recordSignedTurnReceipt } from "../src/vibe/turnReceiptShell.js";

interface FakeTurn {
  receipt_hash: string | null;
  receipt: { outcome: string } | null;
  replies: readonly { id: string }[];
  response: {
    accountEligible: boolean;
    replyKind: "reply" | "compliance";
    reason: string;
    memberId: string | null;
  };
  knownApp: boolean;
}

const handledTurn = (overrides: Partial<FakeTurn> = {}): FakeTurn => ({
  receipt_hash: null,
  receipt: null,
  replies: [{ id: "r1" }, { id: "r2" }],
  response: { accountEligible: true, replyKind: "reply", reason: "normal", memberId: "m1" },
  knownApp: true,
  ...overrides,
});

describe("turnReceipt shell and validation rules", () => {
  test("rejects missing turns, invalid authority, mismatched scope, and invalid delivery payloads without writing", async () => {
    let writes = 0;
    const noWrite = {
      writeReplies: async () => { writes += 1; },
      writeReceipt: async () => { writes += 1; },
    };

    // Missing turn -> TurnUnavailable
    expect(await recordSignedTurnReceipt(
      { digest: "d1", delivery: "accepted", replyIds: ["r1"], providerIds: true, history: true },
      { readTurn: async () => undefined, authorityIsCurrent: () => true, receiptValuesMatch: () => false, ...noWrite },
    )).toBe("TurnUnavailable");

    // Stale authority -> AuthorityInvalid
    expect(await recordSignedTurnReceipt(
      { digest: "d1", delivery: "accepted", replyIds: ["r1", "r2"], providerIds: true, history: true },
      { readTurn: async () => handledTurn(), authorityIsCurrent: () => false, receiptValuesMatch: () => false, ...noWrite },
    )).toBe("AuthorityInvalid");

    // Reversed reply IDs -> ScopeInvalid
    expect(receiptReplyIdsMatch(["r1", "r2"], ["r2", "r1"])).toBe(false);
    expect(lawReceiptRequiresExactOrder("r1", "r2")).toBe(true);
    expect(await recordSignedTurnReceipt(
      { digest: "d1", delivery: "accepted", replyIds: ["r2", "r1"], providerIds: true, history: true },
      { readTurn: async () => handledTurn(), authorityIsCurrent: () => true, receiptValuesMatch: () => false, ...noWrite },
    )).toBe("ScopeInvalid");

    // Empty collected replies cannot carry providerIds or history -> ScopeInvalid
    expect(await recordSignedTurnReceipt(
      { digest: "d1", delivery: "accepted", replyIds: [], providerIds: true, history: false },
      { readTurn: async () => handledTurn({ replies: [] }), authorityIsCurrent: () => true, receiptValuesMatch: () => false, ...noWrite },
    )).toBe("ScopeInvalid");

    // Accepted delivery missing providerIds or account-bound history -> DeliveryInvalid
    expect(await recordSignedTurnReceipt(
      { digest: "d1", delivery: "accepted", replyIds: ["r1", "r2"], providerIds: false, history: true },
      { readTurn: async () => handledTurn(), authorityIsCurrent: () => true, receiptValuesMatch: () => false, ...noWrite },
    )).toBe("DeliveryInvalid");
    expect(await recordSignedTurnReceipt(
      { digest: "d1", delivery: "accepted", replyIds: ["r1", "r2"], providerIds: true, history: false },
      { readTurn: async () => handledTurn(), authorityIsCurrent: () => true, receiptValuesMatch: () => false, ...noWrite },
    )).toBe("DeliveryInvalid");

    // Unknown or rejected delivery with history -> DeliveryInvalid
    for (const delivery of ["unknown", "rejected"] as const) {
      expect(await recordSignedTurnReceipt(
        { digest: "d1", delivery, replyIds: ["r1", "r2"], providerIds: false, history: true },
        { readTurn: async () => handledTurn(), authorityIsCurrent: () => true, receiptValuesMatch: () => false, ...noWrite },
      )).toBe("DeliveryInvalid");
    }
    expect(writes).toBe(0);
  });

  test("stores empty turns, account-free compliance/onboarding turns, and updates replies & receipt together", async () => {
    // Empty turn stores receipt without calling writeReplies
    const emptyOps: string[] = [];
    expect(await recordSignedTurnReceipt(
      { digest: "d-empty", delivery: "accepted", replyIds: [], providerIds: false, history: false },
      {
        readTurn: async () => handledTurn({ replies: [] }),
        authorityIsCurrent: () => true,
        receiptValuesMatch: () => false,
        writeReplies: async () => { emptyOps.push("replies"); },
        writeReceipt: async () => { emptyOps.push("receipt"); },
      },
    )).toBe("Stored");
    expect(emptyOps).toEqual(["receipt"]);

    // Account-free compliance and canonical onboarding_asked omit history; account-bound always requires history
    expect(noHistoryAllowed(true, "compliance", "stop", false, false)).toBe(true);
    expect(noHistoryAllowed(true, "reply", "onboarding_asked", true, true)).toBe(true);
    expect(noHistoryAllowed(true, "reply", "onboarding_asked", false, true)).toBe(false);
    expect(lawAccountBoundReceiptNeedsHistory("compliance", "stop", true, true)).toBe(true);

    const complianceOps: string[] = [];
    expect(await recordSignedTurnReceipt(
      { digest: "d-stop", delivery: "accepted", replyIds: ["r1"], providerIds: true, history: false },
      {
        readTurn: async () => handledTurn({
          replies: [{ id: "r1" }],
          response: { accountEligible: false, replyKind: "compliance", reason: "stop", memberId: null },
        }),
        authorityIsCurrent: () => true,
        receiptValuesMatch: () => false,
        writeReplies: async (_t, status) => { complianceOps.push(`replies:${status}`); },
        writeReceipt: async () => { complianceOps.push("receipt"); },
      },
    )).toBe("Stored");
    expect(complianceOps).toEqual(["replies:sent", "receipt"]);

    // Status mapping
    expect(receiptAccepted("accepted")).toBe(true);
    expect(receiptAccepted("rejected")).toBe(false);
    expect(receiptFinal("accepted")).toBe(true);
    expect(receiptFinal("rejected")).toBe(true);
    expect(receiptFinal("unknown")).toBe(false);
    expect(receiptMessageStatus("accepted")).toBe("sent");
    expect(receiptMessageStatus("unknown")).toBe("send_unknown");
    expect(receiptMessageStatus("rejected")).toBe("refused_gateway");
  });

  test("replays identical receipts without writes, settles unknown to final, and conflicts on other differences", async () => {
    let writes = 0;
    const baseEffects = {
      authorityIsCurrent: () => true,
      writeReplies: async () => { writes += 1; },
      writeReceipt: async () => { writes += 1; },
    };

    // Identical hash -> Replayed
    expect(await recordSignedTurnReceipt(
      { digest: "same-hash", delivery: "accepted", replyIds: ["r1", "r2"], providerIds: true, history: true },
      { ...baseEffects, readTurn: async () => handledTurn({ receipt_hash: "same-hash", receipt: { outcome: "accepted" } }), receiptValuesMatch: () => false },
    )).toBe("Replayed");

    // Different key-order digest but identical values -> Replayed
    expect(await recordSignedTurnReceipt(
      { digest: "other-hash", delivery: "accepted", replyIds: ["r1", "r2"], providerIds: true, history: true },
      { ...baseEffects, readTurn: async () => handledTurn({ receipt_hash: "orig-hash", receipt: { outcome: "accepted" } }), receiptValuesMatch: () => true },
    )).toBe("Replayed");

    // Different receipt after final accepted -> Conflict
    expect(await recordSignedTurnReceipt(
      { digest: "alt-hash", delivery: "rejected", replyIds: ["r1", "r2"], providerIds: false, history: false },
      { ...baseEffects, readTurn: async () => handledTurn({ receipt_hash: "orig-hash", receipt: { outcome: "accepted" } }), receiptValuesMatch: () => false },
    )).toBe("Conflict");
    expect(writes).toBe(0);

    // Different final receipt replacing unknown -> Stored with settled reply status
    const settledStatuses: string[] = [];
    expect(await recordSignedTurnReceipt(
      { digest: "final-hash", delivery: "rejected", replyIds: ["r1", "r2"], providerIds: false, history: false },
      {
        readTurn: async () => handledTurn({ receipt_hash: "unk-hash", receipt: { outcome: "unknown" } }),
        authorityIsCurrent: () => true,
        receiptValuesMatch: () => false,
        writeReplies: async (_t, status) => { settledStatuses.push(status); },
        writeReceipt: async () => { settledStatuses.push("receipt"); },
      },
    )).toBe("Stored");
    expect(settledStatuses).toEqual(["refused_gateway", "receipt"]);
  });
});

describe("turnReceiptJourney single delivery result invariant", () => {
  test("settles unknown to accepted or rejected, replays exact matches, and conflicts on alternative final reports", () => {
    expect(initialJourney).toEqual({ receipt: { tag: "NoReceipt" }, replyStatus: "collected" });
    expect(alwaysReplyStatusMatchesReceipt(initialJourney)).toBe(true);

    // Path 1: collected -> unknown (send_unknown) -> replay unknown -> accepted (sent) -> replay accepted -> conflict on alternative/rejected
    const s1 = stepJourney(initialJourney, { type: "reportDelivery", report: "UnknownReport" });
    expect(s1.out).toEqual(["ReportStored"]);
    expect(s1.state.replyStatus).toBe("send_unknown");
    expect(alwaysReplyStatusMatchesReceipt(s1.state)).toBe(true);

    const s1Replay = stepJourney(s1.state, { type: "reportDelivery", report: "UnknownReport" });
    expect(s1Replay.out).toEqual(["ReportReplayed"]);
    expect(s1Replay.state).toEqual(s1.state);

    const s2 = stepJourney(s1.state, { type: "reportDelivery", report: "AcceptedReport" });
    expect(s2.out).toEqual(["ReportStored"]);
    expect(s2.state.replyStatus).toBe("sent");
    expect(alwaysReplyStatusMatchesReceipt(s2.state)).toBe(true);

    const s2Replay = stepJourney(s2.state, { type: "reportDelivery", report: "AcceptedReport" });
    expect(s2Replay.out).toEqual(["ReportReplayed"]);
    expect(s2Replay.state).toEqual(s2.state);

    for (const conflictReport of ["AlternativeAcceptance", "RejectedReport", "UnknownReport"] as DeliveryReport[]) {
      const conflict = stepJourney(s2.state, { type: "reportDelivery", report: conflictReport });
      expect(conflict.out).toEqual(["ReportConflict"]);
      expect(conflict.state).toEqual(s2.state);
      expect(stepAStoredFinalReportStays(s2.state, conflict.state)).toBe(true);
    }

    // Path 2: collected -> unknown -> rejected (refused_gateway) -> conflict on accepted
    const s3 = stepJourney(s1.state, { type: "reportDelivery", report: "RejectedReport" });
    expect(s3.out).toEqual(["ReportStored"]);
    expect(s3.state.replyStatus).toBe("refused_gateway");
    expect(alwaysReplyStatusMatchesReceipt(s3.state)).toBe(true);

    const s3Conflict = stepJourney(s3.state, { type: "reportDelivery", report: "AcceptedReport" });
    expect(s3Conflict.out).toEqual(["ReportConflict"]);
    expect(s3Conflict.state).toEqual(s3.state);
    expect(stepAStoredFinalReportStays(s3.state, s3Conflict.state)).toBe(true);
  });
});
