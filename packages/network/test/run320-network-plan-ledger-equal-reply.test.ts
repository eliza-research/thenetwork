import { describe, expect, test } from "vitest";
import { planLedger } from "../src/plans.ts";

describe("network-plan-ledger-equal-reply", () => {
  test("network-plan-ledger-equal-reply", () => {
    expect(planLedger("a" as never, [1000], [1000])[0]?.repliedAt).toBe(1000);
    expect(planLedger("a" as never, [1000], [2000])[0]?.repliedAt).toBe(2000);
    expect(planLedger("a" as never, [1000], [])[0]?.repliedAt).toBeUndefined();
  });
});
