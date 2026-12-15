import { describe, expect, test } from "vitest";
import { breakInsUsed } from "../src/attention.ts";

describe("eng-breakins-corrupt-period", () => {
  test("eng-breakins-corrupt-period", () => {
    const ledger = [{ messageId: "a", memberId: "m1", at: 1000, kind: "break_in" }, { messageId: "b", memberId: "m1", at: 2000, kind: "digest" }] as never;
    expect(breakInsUsed(ledger, "m1" as never, 3000, Number.NaN)).toBe(1);
    expect(breakInsUsed(ledger, "m1" as never, 3000, 1)).toBe(1);
  });
});
