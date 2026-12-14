import { describe, expect, test } from "vitest";
import { v14 } from "../src/attention.ts";

const DAY = 86_400_000;
const span = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, joinedAt: -30 * DAY, adult: true, ...over }) as never;

describe("v14 duplicate member spans", () => {
  test("a duplicated span counts once in eligible and withValue", () => {
    const out = v14([{ memberId: "a", at: 0 } as never], [span("a"), span("a"), span("b")], 0, DAY);
    expect(out.byDay).toHaveLength(1);
    expect(out.byDay[0]).toMatchObject({ eligible: 2, withValue: 1 });
    expect(out.mean).toBe(0.5);
  });
  test("a conflicting span that already left makes the member ineligible", () => {
    const out = v14([], [span("a"), span("a", { leftAt: 0 }), span("b")], 0, DAY);
    expect(out.byDay[0]).toMatchObject({ eligible: 1, withValue: 0 });
  });
});
