import { describe, expect, test } from "vitest";
import { breakInsUsed, interruptionsUsed } from "../src/attention.ts";

const now = Date.UTC(2026, 0, 15);
const entry = (messageId: string, at: number, kind = "intro_probe") =>
  ({ memberId: "m1", messageId, at, kind, countsAgainstCap: true }) as never;
const ledger = [entry("a", now - 1000), entry("b", now - 30 * 86_400_000), entry("c", now - 1000, "break_in"), entry("a", now - 500)] as never;

describe("interruptions used with an invalid period", () => {
  test("a non-finite, zero or negative period counts what was already sent", () => {
    expect(interruptionsUsed(ledger, "m1" as never, now, Number.NaN)).toBe(3);
    expect(interruptionsUsed(ledger, "m1" as never, now, 0)).toBe(3);
    expect(interruptionsUsed(ledger, "m1" as never, now, -7)).toBe(3);
    expect(breakInsUsed(ledger, "m1" as never, now, Number.POSITIVE_INFINITY)).toBe(1);
  });

  test("a plain period keeps its window", () => {
    expect(interruptionsUsed(ledger, "m1" as never, now, 7)).toBe(2);
    expect(interruptionsUsed(ledger, "m1" as never, now, 90)).toBe(3);
    expect(breakInsUsed(ledger, "m1" as never, now, 7)).toBe(1);
  });
});
