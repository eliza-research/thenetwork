import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("payment-blind billing key guard on cyclic or deep DTOs", () => {
  test("a self-referential clean DTO passes instead of overflowing the stack", () => {
    const dto: Record<string, unknown> = { roleId: "role_1", meta: {} };
    (dto.meta as Record<string, unknown>).self = dto;
    expect(() => assertPaymentBlindDto(dto)).not.toThrow();
  });

  test("a billing key inside a self-referential DTO is named, not a RangeError", () => {
    const dto: Record<string, unknown> = { roleId: "role_1", meta: { monthlySaasCents: 29900 } };
    (dto.meta as Record<string, unknown>).self = dto;
    expect(() => assertPaymentBlindDto(dto)).toThrow(/PAYMENT_BLIND_VIOLATION.*meta\.monthlySaasCents/);
  });

  test("a billing key at the bottom of a deeply nested DTO is still found", () => {
    let deep: Record<string, unknown> = { billingKind: "BillingFlatSaas" };
    for (let i = 0; i < 20_000; i += 1) deep = { next: deep };
    expect(() => assertPaymentBlindDto(deep)).toThrow(/PAYMENT_BLIND_VIOLATION/);
  });

  test("a deeply nested clean DTO passes", () => {
    let deep: Record<string, unknown> = { roleId: "role_1" };
    for (let i = 0; i < 20_000; i += 1) deep = { next: deep };
    expect(() => assertPaymentBlindDto(deep)).not.toThrow();
  });
});
