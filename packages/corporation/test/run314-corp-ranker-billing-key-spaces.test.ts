import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-billing-key-spaces", () => {
  test("corp-ranker-billing-key-spaces", () => {
    expect(() => assertPaymentBlindDto({ "billing kind": "paid" })).toThrow(/PAYMENT_BLIND/);
    expect(() => assertPaymentBlindDto({ "placement.fee.cents": 5 })).toThrow(/PAYMENT_BLIND/);
    expect(() => assertPaymentBlindDto({ roleId: "r1", title: "Eng" })).not.toThrow();
  });
});
