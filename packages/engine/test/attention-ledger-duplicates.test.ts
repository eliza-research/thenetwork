import { describe, expect, test } from "vitest";
import { annoyance, unansweredInterruptions } from "../src/attention.ts";
import type { AttentionLedgerEntry } from "../src/types.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 20, 12, 0);
const memberId = "m1" as AttentionLedgerEntry["memberId"];
const row = (patch: Partial<AttentionLedgerEntry>): AttentionLedgerEntry => ({
  messageId: "msg-1", memberId, kind: "digest", at: NOW - 100 * HOUR,
  countsAgainstCap: true, itemIds: ["i1"], ...patch,
});

describe("duplicate ledger rows for one message", () => {
  test("a retried row without reply fields does not resurrect an answered message as unanswered", () => {
    const ledger = [
      row({ repliedAt: NOW - 99 * HOUR, replyKind: "less" }),
      row({ at: NOW - 90 * HOUR }),
    ];
    expect(unansweredInterruptions(ledger, memberId, NOW)).toBe(0);
    expect(annoyance(ledger, memberId, NOW)).toBeGreaterThan(1);
  });

  test("a reply recorded only on the later duplicate row still counts", () => {
    const ledger = [
      row({}),
      row({ at: NOW - 90 * HOUR, repliedAt: NOW - 89 * HOUR, replyKind: "less" }),
    ];
    expect(unansweredInterruptions(ledger, memberId, NOW)).toBe(0);
    expect(annoyance(ledger, memberId, NOW)).toBeGreaterThan(1);
  });

  test("a genuinely unanswered message still counts once", () => {
    const ledger = [row({}), row({ at: NOW - 90 * HOUR })];
    expect(unansweredInterruptions(ledger, memberId, NOW)).toBe(1);
  });
});
