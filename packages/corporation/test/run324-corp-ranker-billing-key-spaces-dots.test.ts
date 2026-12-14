import { describe, expect, test } from "vitest";
import { assertPaymentBlindDto } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-billing-key-spaces-dots", () => {
  test("corp-ranker-billing-key-spaces-dots", () => {
    expect(() => assertPaymentBlindDto({ "billing kind": "paid" })).toThrow(); expect(() => assertPaymentBlindDto({ "billing.kind": "paid" })).toThrow();
    expect(() => assertPaymentBlindDto({ title: "Engineer", city: "nyc" })).not.toThrow();
  });
});
