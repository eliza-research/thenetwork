import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-build-cache-settings", () => {
  test("harness-isolated-env-build-cache-settings", () => {
    for (const k of ["BAZEL_REMOTE_CACHE_TOKEN", "GRADLE_ENTERPRISE_ACCESS_KEY", "SCCACHE_BUCKET", "CCACHE_DIR", "BUILDKITE_AGENT_TOKEN"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["BAZEL_REMOTE_CACHE_TOKEN", "GRADLE_ENTERPRISE_ACCESS_KEY", "SCCACHE_BUCKET", "CCACHE_DIR", "BUILDKITE_AGENT_TOKEN"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["BAZEL_REMOTE_CACHE_TOKEN", "GRADLE_ENTERPRISE_ACCESS_KEY", "SCCACHE_BUCKET", "CCACHE_DIR", "BUILDKITE_AGENT_TOKEN"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
