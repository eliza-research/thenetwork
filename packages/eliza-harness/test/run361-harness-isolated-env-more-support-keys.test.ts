import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-more-support-keys", () => {
  test("harness-isolated-env-more-support-keys", () => {
    for (const k of ["CRISP_API_KEY", "DRIFT_ACCESS_TOKEN", "TAWK_API_KEY", "HELPSCOUT_API_KEY", "FRONT_API_TOKEN"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["CRISP_API_KEY", "DRIFT_ACCESS_TOKEN", "TAWK_API_KEY", "HELPSCOUT_API_KEY", "FRONT_API_TOKEN"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["CRISP_API_KEY", "DRIFT_ACCESS_TOKEN", "TAWK_API_KEY", "HELPSCOUT_API_KEY", "FRONT_API_TOKEN"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
