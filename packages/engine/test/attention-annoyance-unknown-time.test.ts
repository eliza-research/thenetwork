import { describe, expect, test } from "vitest";
import { annoyance } from "../src/attention.ts";
import type { AttentionLedgerEntry } from "../src/types.ts";

const HOUR = 3600_000;
const at = Date.UTC(2026, 11, 1, 12);
const entry: AttentionLedgerEntry = {
  messageId: "msg1",
  memberId: "m1" as AttentionLedgerEntry["memberId"],
  at,
  kind: "digest",
  itemIds: ["i1"],
  countsAgainstCap: true,
  repliedAt: at + HOUR,
  replyKind: "less",
};

describe("annoyance with an unknown time", () => {
  test("a NaN now reads as the most cautious multiplier, not NaN", () => {
    const r = annoyance([entry], entry.memberId, Number.NaN);
    expect(Number.isFinite(r)).toBe(true);
    expect(r).toBeGreaterThan(1);
    expect(annoyance([], entry.memberId, Number.NaN)).toBe(r);
  });

  test("a known time keeps the learned multiplier", () => {
    expect(annoyance([], entry.memberId, at + 2 * HOUR)).toBe(1);
    expect(annoyance([entry], entry.memberId, at + 2 * HOUR)).toBeGreaterThan(1);
  });
});
