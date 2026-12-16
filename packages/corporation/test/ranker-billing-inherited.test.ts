import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("payment-blind billing key guard", () => {
  test("a billing field inherited through the prototype chain is refused", () => {
    const dto = Object.create({ billingKind: "BillingFlatSaas" }) as Record<string, unknown>;
    dto.roleId = "role_1";
    expect(dto.billingKind).toBe("BillingFlatSaas");
    expect(() => assertPaymentBlindDto(dto)).toThrow(/PAYMENT_BLIND_VIOLATION/);
    const nested = { roleId: "role_1", meta: Object.create({ placement_fee_cents: 5000 }) };
    expect(() => assertPaymentBlindDto(nested)).toThrow(/PAYMENT_BLIND_VIOLATION/);
  });

  test("a cyclic DTO is judged on its billing keys, not a stack overflow", () => {
    const clean: Record<string, unknown> = { roleId: "role_1", requiredSkills: ["ts"] };
    clean.self = clean;
    expect(() => assertPaymentBlindDto(clean)).not.toThrow();
    const dirty: Record<string, unknown> = { roleId: "role_1", billingKind: "BillingFlatSaas" };
    dirty.self = dirty;
    expect(() => assertPaymentBlindDto(dirty)).toThrow(/PAYMENT_BLIND_VIOLATION/);
  });
});
