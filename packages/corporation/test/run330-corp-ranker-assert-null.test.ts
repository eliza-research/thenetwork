import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-assert-null", () => {
  test("corp-ranker-assert-null", () => {
    expect(() => assertPaymentBlindDto(null)).toThrow(/PAYMENT_BLIND/); expect(() => assertPaymentBlindDto("role")).toThrow(/PAYMENT_BLIND/); expect(() => assertPaymentBlindDto([])).toThrow(/PAYMENT_BLIND/);
    expect(() => assertPaymentBlindDto({ roleId: "r1" })).not.toThrow();
  });
});
