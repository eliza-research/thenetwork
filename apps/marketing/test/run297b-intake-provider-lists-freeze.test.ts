import { describe, expect, test } from "vitest";
import { DATING_INTAKE_SOURCES, FALLBACK_PROVIDER_ORDER, isDatingIntakeSource, SUPPORTED_CITIES, SUPPORTED_SUBSCRIPTION_PROVIDERS } from "../src/constants.ts";

describe("marketing intake and provider lists", () => {
  test("the lists cannot be mutated through their exports", () => {
    expect(Object.isFrozen(DATING_INTAKE_SOURCES)).toBe(true);
    expect(Object.isFrozen(SUPPORTED_CITIES)).toBe(true);
    expect(Object.isFrozen(SUPPORTED_SUBSCRIPTION_PROVIDERS)).toBe(true);
    expect(Object.isFrozen(FALLBACK_PROVIDER_ORDER)).toBe(true);
    expect(() => {
      (DATING_INTAKE_SOURCES as string[]).push("facebook");
    }).toThrow();
    expect(isDatingIntakeSource("tinder")).toBe(true);
    expect(isDatingIntakeSource("facebook")).toBe(false);
  });
});
