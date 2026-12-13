import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("payment-blind billing key guard", () => {
  test("case, snake_case, kebab-case and Map billing keys are refused", () => {
    for (const dto of [
      { BillingKind: "BillingFlatSaas" },
      { placement_fee_cents: 5000 },
      { "is-paid-employer": true },
      { meta: { monthly_saas_cents: 29900 } },
      { extras: new Map([["placementFeeBps", 1000]]) },
      { extras: new Set([{ stripe_subscription_id: "sub_1" }]) },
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
