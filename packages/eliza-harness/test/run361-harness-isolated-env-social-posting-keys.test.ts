import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-social-posting-keys", () => {
  test("harness-isolated-env-social-posting-keys", () => {
    for (const k of ["BUFFER_ACCESS_TOKEN", "HOOTSUITE_ACCESS_TOKEN", "TYPEFULLY_API_KEY", "PUBLER_API_KEY", "AYRSHARE_API_KEY"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["BUFFER_ACCESS_TOKEN", "HOOTSUITE_ACCESS_TOKEN", "TYPEFULLY_API_KEY", "PUBLER_API_KEY", "AYRSHARE_API_KEY"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["BUFFER_ACCESS_TOKEN", "HOOTSUITE_ACCESS_TOKEN", "TYPEFULLY_API_KEY", "PUBLER_API_KEY", "AYRSHARE_API_KEY"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
