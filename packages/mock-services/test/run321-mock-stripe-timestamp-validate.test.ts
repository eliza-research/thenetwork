import { describe, expect, test } from "vitest";
import { signStripePayload } from "../src/webhooks.ts";

describe("mock-stripe-timestamp-validate", () => {
  test("mock-stripe-timestamp-validate", () => {
    expect(() => signStripePayload("test-signing-key", 1700000000.5, "{}")).toThrow(RangeError);
    expect(() => signStripePayload("test-signing-key", Number.NaN, "{}")).toThrow(RangeError);
    expect(signStripePayload("test-signing-key", 1700000000, "{}")).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
  });
});
