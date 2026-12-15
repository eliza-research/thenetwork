import { describe, expect, test } from "vitest";
import { planLedger } from "../src/plans.ts";

describe("net-plan-ledger-reply-same-ms", () => {
  test("net-plan-ledger-reply-same-ms", () => {
    expect(planLedger("m1" as never, [1000], [1000])[0]?.repliedAt).toBe(1000);
    expect(planLedger("m1" as never, [1000], [999])[0]?.repliedAt).toBeUndefined();
    expect(planLedger("m1" as never, [1000], [1500])[0]?.repliedAt).toBe(1500);
  });
});
