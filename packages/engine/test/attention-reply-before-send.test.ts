import { describe, expect, test } from "vitest";
import { annoyance, attentionMetrics, unansweredInterruptions, type MemberAttention } from "../src/attention.ts";
import type { AttentionLedgerEntry } from "../src/types.ts";

const HOUR = 3600_000;
const at = Date.UTC(2026, 11, 1, 12);
const now = at + 100 * HOUR;
const entry = (repliedAt?: number): AttentionLedgerEntry => ({
  messageId: "msg1", memberId: "m1" as MemberAttention["memberId"], at,
  kind: "digest", itemIds: ["i1"], countsAgainstCap: true,
  ...(repliedAt === undefined ? {} : { repliedAt, replyKind: "pick" as const }),
});

describe("reply timestamps before the send", () => {
  test("a pre-send repliedAt does not lift the unanswered count", () => {
    expect(unansweredInterruptions([entry(at - HOUR)], "m1" as never, now)).toBe(1);
    expect(unansweredInterruptions([entry(at + HOUR)], "m1" as never, now)).toBe(0);
  });
  test("a pre-send repliedAt does not count as answered in metrics", () => {
    const metrics = (ledger: AttentionLedgerEntry[]) => attentionMetrics({
      ledger, members: [{ id: "m1", joinedAt: 0, adult: true } as never],
      values: [], autoPauses: [], stops: [], start: at - 24 * HOUR, end: now,
    });
    expect(metrics([entry(at - HOUR)]).unansweredRate).toBe(1);
    expect(metrics([entry(at - HOUR), entry(at + HOUR)]).unansweredRate).toBe(0);
    expect(metrics([entry(at + HOUR)]).unansweredRate).toBe(0);
    expect(metrics([entry()]).unansweredRate).toBe(1);
    expect(metrics([entry(), { ...entry(at + HOUR), at: at + 2 * HOUR }]).unansweredRate).toBe(1);
    expect(metrics([entry(), { ...entry(at + 3 * HOUR), at: at + 2 * HOUR }]).unansweredRate).toBe(0);
    expect(metrics([entry(at + HOUR), { ...entry(), at: at + 2 * HOUR }]).unansweredRate).toBe(1);
  });
  test("a pre-send repliedAt does not suppress annoyance", () => {
    expect(annoyance([entry(at - HOUR)], "m1" as never, now)).toBeGreaterThan(1);
    expect(annoyance([entry(at + HOUR)], "m1" as never, now)).toBeLessThanOrEqual(1);
  });
});
