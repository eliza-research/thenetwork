import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-feature-flag-keys", () => {
  test("harness-isolated-env-feature-flag-keys", () => {
    for (const k of ["LAUNCHDARKLY_SDK_KEY", "SPLIT_API_KEY", "FLAGSPLIT_ENVIRONMENT_KEY", "GROWTHBOOK_API_KEY", "STATSIG_SERVER_SECRET_KEY"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["LAUNCHDARKLY_SDK_KEY", "SPLIT_API_KEY", "FLAGSPLIT_ENVIRONMENT_KEY", "GROWTHBOOK_API_KEY", "STATSIG_SERVER_SECRET_KEY"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["LAUNCHDARKLY_SDK_KEY", "SPLIT_API_KEY", "FLAGSPLIT_ENVIRONMENT_KEY", "GROWTHBOOK_API_KEY", "STATSIG_SERVER_SECRET_KEY"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
