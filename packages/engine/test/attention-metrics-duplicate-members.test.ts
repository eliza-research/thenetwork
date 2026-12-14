import { describe, expect, test } from "vitest";
import { attentionMetrics } from "../src/attention.ts";

const DAY = 86_400_000;
const span = (id: string) => ({ id, joinedAt: 0, adult: true }) as never;

describe("attentionMetrics duplicate members", () => {
  test("member-weeks count each member once", () => {
    const out = attentionMetrics({
      ledger: [], members: [span("a"), span("a"), span("b")], values: [],
      autoPauses: [], stops: [], start: 0, end: 28 * DAY,
    });
    expect(out.memberWeeks).toBe(8);
  });
});
