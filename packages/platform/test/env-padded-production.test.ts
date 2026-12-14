import { describe, expect, test } from "vitest";
import { bootConfigProblems, devShortcutsAllowed, isProduction, platformEnv } from "../src/env.ts";

describe("environment names with padding or capitals", () => {
  test("a padded or capitalised production NODE_ENV still refuses dev shortcuts", () => {
    for (const nodeEnv of [" production ", "Production", "PRODUCTION"]) {
      const env = { PLATFORM_ENV: "dev", NODE_ENV: nodeEnv };
      expect(isProduction(env)).toBe(true);
      expect(devShortcutsAllowed(env)).toBe(false);
      expect(bootConfigProblems(env)).toEqual(["a NODE_ENV other than production when PLATFORM_ENV=dev"]);
    }
  });

  test("a padded or capitalised PLATFORM_ENV reads as the declared environment", () => {
    expect(platformEnv({ PLATFORM_ENV: " production " })).toBe("production");
    expect(platformEnv({ PLATFORM_ENV: "Staging" })).toBe("staging");
    expect(platformEnv({ PLATFORM_ENV: "DEV" })).toBe("dev");
    expect(bootConfigProblems({ PLATFORM_ENV: " production " })).not.toContain(
      "PLATFORM_ENV must be one of production, staging, dev",
    );
  });

  test("exact values keep their current meaning", () => {
    expect(platformEnv({ PLATFORM_ENV: "dev", NODE_ENV: "development" })).toBe("dev");
    expect(devShortcutsAllowed({ PLATFORM_ENV: "dev", NODE_ENV: "development" })).toBe(true);
    expect(isProduction({ PLATFORM_ENV: "production", NODE_ENV: "production" })).toBe(true);
    expect(platformEnv({ PLATFORM_ENV: "prod" })).toBeUndefined();
  });
});
