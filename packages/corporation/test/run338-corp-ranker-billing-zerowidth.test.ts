import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-billing-zerowidth", () => {
  test("corp-ranker-billing-zerowidth", () => {
    expect(() => assertPaymentBlindDto({ roleId: "r1", "billing\u200bKind": "paid" })).toThrow(/PAYMENT_BLIND/);
    expect(() => assertPaymentBlindDto({ roleId: "r1", title: "Eng" })).not.toThrow();
  });
});
