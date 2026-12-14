import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("payment-blind billing key separators", () => {
  test("dotted and spaced billing keys are refused", () => {
    for (const dto of [
      { "billing.kind": "BillingFlatSaas" },
      { "billing kind": "BillingFlatSaas" },
      { meta: { "monthly.saas.cents": 29900 } },
      { extras: new Map([["placement fee bps", 1000]]) },
    ]) {
      expect(() => assertPaymentBlindDto(dto)).toThrow(/PAYMENT_BLIND_VIOLATION/);
    }
  });

  test("a clean job-fit DTO still passes", () => {
    expect(() =>
      assertPaymentBlindDto({ roleId: "role_1", title: "Engineer", requiredSkills: ["ts"] }),
    ).not.toThrow();
  });
});
