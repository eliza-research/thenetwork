import { describe, expect, test } from "vitest";
import { CONSUMER_FIAT_PROVIDERS } from "../src/slop-cash-bridge.ts";

describe("consumer fiat providers freeze", () => {
  test("the provider list is frozen", () => {
    expect(Object.isFrozen(CONSUMER_FIAT_PROVIDERS)).toBe(true);
    expect(() => (CONSUMER_FIAT_PROVIDERS as unknown as string[]).push("wire")).toThrow();
    expect(CONSUMER_FIAT_PROVIDERS).toEqual(["stripe_connect", "ach", "tremendous"]);
  });
});
