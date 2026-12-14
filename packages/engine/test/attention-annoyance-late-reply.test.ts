import { describe, expect, test } from "vitest";
import { annoyance } from "../src/attention.ts";
import type { AttentionLedgerEntry } from "../src/types.ts";

const HOUR = 3600e3;
const T0 = Date.UTC(2026, 11, 1);
const NOW = T0 + 100 * HOUR;
const MEMBER = "m1" as AttentionLedgerEntry["memberId"];

const entry = (replyHours?: number, replyKind?: AttentionLedgerEntry["replyKind"]): AttentionLedgerEntry[] => [{
  messageId: "msg-1", memberId: MEMBER, at: T0, kind: "digest", itemIds: [], countsAgainstCap: true,
  ...(replyHours === undefined ? {} : { repliedAt: T0 + replyHours * HOUR, replyKind }),
}];

const decayedUnanswered = 1 + 0.25 * Math.pow(2, -28 / 720);

describe("annoyance with a reply after the unanswered deadline", () => {
  test("a late \"less\" applies x1.5 on top of the unanswered charge", () => {
    expect(annoyance(entry(100, "less"), MEMBER, NOW)).toBeCloseTo(decayedUnanswered * 1.5, 9);
  });

  test("a late \"stop\" applies x1.5 on top of the unanswered charge", () => {
    expect(annoyance(entry(100, "stop"), MEMBER, NOW)).toBeCloseTo(decayedUnanswered * 1.5, 9);
  });

  test("a late \"more\" applies x0.8 instead of raising the price", () => {
    const r = annoyance(entry(100, "more"), MEMBER, NOW);
    expect(r).toBeCloseTo(decayedUnanswered * 0.8, 9);
    expect(r).toBeLessThan(annoyance(entry(), MEMBER, NOW));
  });

  test("the deadline includes its last instant and ignores future replies", () => {
    expect(annoyance(entry(72, "pick"), MEMBER, NOW)).toBe(1);
    expect(annoyance(entry(101, "less"), MEMBER, NOW)).toBeCloseTo(decayedUnanswered, 9);
    expect(annoyance(entry(-1, "more"), MEMBER, NOW)).toBeCloseTo(decayedUnanswered, 9);
  });

  test("timely replies and no reply are unchanged", () => {
    expect(annoyance(entry(), MEMBER, NOW)).toBeCloseTo(decayedUnanswered, 9);
    expect(annoyance(entry(100, "pick"), MEMBER, NOW)).toBeCloseTo(decayedUnanswered, 9);
    expect(annoyance(entry(10, "less"), MEMBER, NOW)).toBeCloseTo(1 + 0.5 * Math.pow(2, -90 / 720), 9);
  });
});
