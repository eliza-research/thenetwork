import { describe, expect, test } from "vitest";
import { stagingSiteOrigins } from "../src/apps.ts";

describe("plat-staging-env-padded-case", () => {
  test("plat-staging-env-padded-case", () => {
    const env = { PLATFORM_ENV: " Staging ", STAGING_SITE_ORIGINS: JSON.stringify({ slop: "https://staging.example.com" }) };
    expect(stagingSiteOrigins(env)).toEqual({ slop: "https://staging.example.com" });
    expect(() => stagingSiteOrigins({ ...env, PLATFORM_ENV: "production" })).toThrow();
  });
});
