import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-podcast-keys", () => {
  test("harness-isolated-env-podcast-keys", () => {
    const env = isolatedEnv({ TRANSISTOR_API_KEY: "x", BUZZSPROUT_API_KEY: "x", CAPTIVATE_API_KEY: "x", SIMPLECAST_API_KEY: "x", LIBSYN_API_KEY: "x", KEEP_ME: "yes" }); expect(env["TRANSISTOR_API_KEY"]).toBeUndefined(); expect(env["BUZZSPROUT_API_KEY"]).toBeUndefined(); expect(env["CAPTIVATE_API_KEY"]).toBeUndefined(); expect(env["SIMPLECAST_API_KEY"]).toBeUndefined(); expect(env["LIBSYN_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
