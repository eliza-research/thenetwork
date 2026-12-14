import { describe, expect, test } from "vitest";
import { stagingSiteOrigins } from "../src/apps.ts";

describe("plat-staging-origins-env-case", () => {
  test("plat-staging-origins-env-case", () => {
    const origins = JSON.stringify({ slop: "https://staging.example.com" });
    expect(stagingSiteOrigins({ STAGING_SITE_ORIGINS: origins, PLATFORM_ENV: "Staging" })).toEqual({ slop: "https://staging.example.com" });
    expect(() => stagingSiteOrigins({ STAGING_SITE_ORIGINS: origins, PLATFORM_ENV: "production" })).toThrow(/staging only/); expect(() => stagingSiteOrigins({ STAGING_SITE_ORIGINS: origins, PLATFORM_ENV: "staging", DEPLOY_TARGET: " Production " })).toThrow(/staging only/); expect(stagingSiteOrigins({ STAGING_SITE_ORIGINS: origins, PLATFORM_ENV: " staging ", DEPLOY_TARGET: "Staging" })).toEqual({ slop: "https://staging.example.com" });
  });
});
