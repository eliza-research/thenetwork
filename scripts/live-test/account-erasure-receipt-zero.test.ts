import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ACCOUNT_ERASURE_CASE_ID, ACCOUNT_ERASURE_TESTS, getCaseById } from "./manifest.ts";
import { createEmptyState, markManualCase, recordCaseResult, writeCaseLog } from "./state.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe("account erasure receipt hashes", () => {
  test("an all-zero placeholder revision or hash does not sign off account erasure", () => {
    const def = getCaseById(ACCOUNT_ERASURE_CASE_ID)!;
    const dir = mkdtempSync(join(tmpdir(), "erasure-zero-"));
    dirs.push(dir);
    const state = createEmptyState();
    const logFile = writeCaseLog(dir, {
      id: def.id, suite: def.suite, phase: def.phase, mode: def.mode, probeKey: def.probeKey,
      startedAt: "2026-12-03T00:00:00Z", finishedAt: "2026-12-03T00:00:01Z", durationMs: 1000,
      status: "manual_pending", summary: "Synthetic account erasure probe receipt", exitCode: 0,
      safety: { allowlistChecks: 0, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 },
      details: { verifiedTests: Object.values(ACCOUNT_ERASURE_TESTS).flat() },
    });
    recordCaseResult(state, def, { status: "manual_pending", logFile });
    const stage = {
      backendRevision: "a".repeat(40), privateReceiptSha256: "b".repeat(64), uploadedObjects: 2, orphanedObjects: 0,
    };
    expect(() => markManualCase(state, def, "pass", JSON.stringify({ ...stage, backendRevision: "0".repeat(40) })))
      .toThrow("redacted staged private R2 receipt");
    expect(() => markManualCase(state, def, "pass", JSON.stringify({ ...stage, privateReceiptSha256: "0".repeat(64) })))
      .toThrow("redacted staged private R2 receipt");
    expect(markManualCase(state, def, "pass", JSON.stringify(stage))).toMatchObject({ status: "manual_passed" });
  });
});
