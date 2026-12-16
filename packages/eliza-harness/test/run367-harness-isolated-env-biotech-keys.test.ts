import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-biotech-keys", () => {
  test("harness-isolated-env-biotech-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BENCHLING_API_KEY: "x", ILLUMINA_API_KEY: "x", TWIST_BIOSCIENCE_API_KEY: "x", SANGAMO_API_KEY: "x", GINKGO_API_KEY: "x" }); expect(env.BENCHLING_API_KEY).toBeUndefined(); expect(env.ILLUMINA_API_KEY).toBeUndefined(); expect(env.TWIST_BIOSCIENCE_API_KEY).toBeUndefined(); expect(env.SANGAMO_API_KEY).toBeUndefined(); expect(env.GINKGO_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
