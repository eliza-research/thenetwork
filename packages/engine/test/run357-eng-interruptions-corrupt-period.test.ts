import { describe, expect, test } from "vitest";
import { interruptionsUsed } from "../src/attention.ts";

describe("eng-interruptions-corrupt-period", () => {
  test("eng-interruptions-corrupt-period", () => {
    const ledger = [{ messageId: "a", memberId: "m1", at: 1000, countsAgainstCap: true }, { messageId: "b", memberId: "m1", at: 2000, countsAgainstCap: true }] as never;
    expect(interruptionsUsed(ledger, "m1" as never, 3000, Number.NaN)).toBe(2);
    expect(interruptionsUsed(ledger, "m1" as never, 3000, 1)).toBe(2);
  });
});
