import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("payment-blind DTO shape guard", () => {
  test("null, primitive and array DTOs are refused, not waved through", () => {
    for (const dto of [null, undefined, "role_1", 42, true, []]) {
      expect(() => assertPaymentBlindDto(dto)).toThrow(/PAYMENT_BLIND_VIOLATION/);
    }
  });

  test("a clean role object still passes", () => {
    expect(() =>
      assertPaymentBlindDto({ roleId: "role_1", title: "Engineer", requiredSkills: ["ts"] }),
    ).not.toThrow();
  });
});
