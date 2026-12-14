import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-billing-cycle", () => {
  test("corp-ranker-billing-cycle", () => {
    const dto: Record<string, unknown> = { roleId: "r1", title: "Engineer" }; dto.self = dto; expect(() => assertPaymentBlindDto(dto)).not.toThrow(); const bad: Record<string, unknown> = { roleId: "r1", monthlySaasCents: 100 }; bad.self = bad; expect(() => assertPaymentBlindDto(bad)).toThrow(/PAYMENT_BLIND_VIOLATION/);
    expect(() => assertPaymentBlindDto({ roleId: "r1", title: "Engineer", requiredSkills: ["ts"] })).not.toThrow();
  });
});
