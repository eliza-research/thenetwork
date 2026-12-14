import { describe, expect, test } from "vitest";
import { planLedger } from "../src/plans.ts";

describe("net-plan-ledger-invalid-sent", () => {
  test("net-plan-ledger-invalid-sent", () => {
    expect(planLedger("m1" as never, [1000, 1000, Number.NaN]).length).toBe(1); expect(planLedger("m1" as never, [2000, 1000]).map(e => e.at)).toEqual([1000, 2000]);
    expect(planLedger("m1" as never, [1000], [2000])[0]?.repliedAt).toBe(2000);
  });
});
