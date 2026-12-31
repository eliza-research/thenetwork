import { describe, expect, test } from "vitest";
import { attentionMetrics } from "../src/attention.ts";

const DAY = 86_400_000;
const span = (id: string, joinedAt: number, leftAt?: number) =>
  ({ id, joinedAt, adult: true, ...(leftAt === undefined ? {} : { leftAt }) }) as never;

describe("attentionMetrics member-weeks exposure", () => {
  test("weeks after a member leaves are not counted", () => {
    const out = attentionMetrics({
      ledger: [], members: [span("a", 0, 7 * DAY), span("b", 0)], values: [],
      autoPauses: [], stops: [], start: 0, end: 28 * DAY,
    });
    // a: 1 week (left at day 7), b: 4 weeks.
    expect(out.memberWeeks).toBe(5);
  });

  test("duplicate and rejoin spans of one member union instead of double-counting", () => {
    const out = attentionMetrics({
      ledger: [],
      members: [span("a", 0, 7 * DAY), span("a", 0, 7 * DAY), span("a", 14 * DAY, 21 * DAY), span("b", 0)],
      values: [], autoPauses: [], stops: [], start: 0, end: 28 * DAY,
    });
    // a: days 0-7 plus 14-21 = 2 weeks, b: 4 weeks.
    expect(out.memberWeeks).toBe(6);
  });

  test("a span entirely before the window contributes nothing", () => {
    const out = attentionMetrics({
      ledger: [], members: [span("a", 0, 7 * DAY)], values: [],
      autoPauses: [], stops: [], start: 14 * DAY, end: 28 * DAY,
    });
    expect(out.memberWeeks).toBe(0);
  });
});
