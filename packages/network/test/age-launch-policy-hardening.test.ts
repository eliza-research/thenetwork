import { describe, expect, test } from "vitest";
import {
  allowMinorsFromEnv,
  canEnterLaneUnderLaunchPolicy,
  requiresAgeVerification,
} from "../src/age-launch-policy.ts";

describe("age-launch-policy hardening", () => {
  test("allowMinorsFromEnv ignores inherited prototype properties and non-string values", () => {
    const inherited = Object.create({ NETWORK_ALLOW_MINORS: "1" }) as Record<string, string | undefined>;
    expect(allowMinorsFromEnv(inherited)).toBe(false);
    expect(allowMinorsFromEnv({ NETWORK_ALLOW_MINORS: 1 as unknown as string })).toBe(false);
    expect(allowMinorsFromEnv(null as unknown as Record<string, string | undefined>)).toBe(false);
    expect(allowMinorsFromEnv({ NETWORK_ALLOW_MINORS: "true" })).toBe(true);
    expect(allowMinorsFromEnv({ NETWORK_ALLOW_MINORS: "false" })).toBe(false);
  });

  test("canEnterLaneUnderLaunchPolicy and requiresAgeVerification fail closed on unknown apps", () => {
    expect(canEnterLaneUnderLaunchPolicy(25, "unknown_app" as never)).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(25, "" as never)).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(25, "love")).toBe(true);

    expect(requiresAgeVerification({ age: 30, app: "unknown_app" as never })).toBe(true);
    expect(requiresAgeVerification(null as never)).toBe(true);
    expect(requiresAgeVerification({ age: 30, app: "friendship" })).toBe(false);
  });
});
