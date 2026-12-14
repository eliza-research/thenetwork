import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-billing-symbol-keys", () => {
  test("corp-ranker-billing-symbol-keys", () => {
    const dto: Record<string | symbol, unknown> = {}; Object.defineProperty(dto, "salary", { value: 100, enumerable: false }); expect(() => assertPaymentBlindDto(dto)).toThrow("salary"); const dto2: Record<string | symbol, unknown> = {}; dto2[Symbol("salary")] = 100; expect(() => assertPaymentBlindDto(dto2)).toThrow("Symbol(salary)");
    expect(() => assertPaymentBlindDto({ title: "Engineer" })).not.toThrow();
  });
});
