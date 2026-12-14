import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-billing-symbol-keys", () => {
  test("corp-ranker-billing-symbol-keys", () => {
    const dto: Record<string | symbol, unknown> = {}; Object.defineProperty(dto, "placementFeeCents", { value: 100, enumerable: false }); expect(() => assertPaymentBlindDto(dto)).toThrow("placementFeeCents"); const dto2: Record<string | symbol, unknown> = {}; dto2[Symbol("placement_fee_cents")] = 100; expect(() => assertPaymentBlindDto(dto2)).toThrow("Symbol(placement_fee_cents)"); expect(() => assertPaymentBlindDto(new Map([[Symbol("placementFeeCents"), 100]]))).toThrow("Symbol(placementFeeCents)");
    expect(() => assertPaymentBlindDto({ title: "Engineer" })).not.toThrow();
  });
});
