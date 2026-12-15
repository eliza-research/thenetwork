import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("payment-blind billing key guard", () => {
  test("non-enumerable, symbol-keyed and array-hung billing keys are refused", () => {
    const hidden: Record<string, unknown> = { roleId: "role_1" };
    Object.defineProperty(hidden, "billingKind", { value: "BillingFlatSaas", enumerable: false });
    const extras: unknown[] = ["ts"];
    Object.assign(extras, { placementFeeCents: 5000 });
    for (const dto of [
      hidden,
      { roleId: "role_1", [Symbol("billingKind")]: "BillingFlatSaas" },
      { roleId: "role_1", meta: { [Symbol("placement_fee_cents")]: 5000 } },
      { roleId: "role_1", requiredSkills: extras },
      { roleId: "role_1", extras: new Map([[Symbol("stripeSubscriptionId"), "sub_1"]]) },
    ]) {
      expect(() => assertPaymentBlindDto(dto)).toThrow(/PAYMENT_BLIND_VIOLATION/);
    }
  });

  test("a clean DTO with hidden job-fit fields still passes", () => {
    const dto: Record<string, unknown> = { roleId: "role_1", requiredSkills: ["ts"] };
    Object.defineProperty(dto, "internalNote", { value: "fit", enumerable: false });
    expect(() => assertPaymentBlindDto(dto)).not.toThrow();
  });
});
