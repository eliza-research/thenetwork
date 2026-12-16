import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-coworking-keys", () => {
  test("harness-isolated-env-coworking-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", COBOT_API_KEY: "x", OFFICERND_API_KEY: "x", NEXUDUS_API_KEY: "x", ESSENSYS_API_KEY: "x", SALTO_KS_API_KEY: "x" }); expect(env.COBOT_API_KEY).toBeUndefined(); expect(env.OFFICERND_API_KEY).toBeUndefined(); expect(env.NEXUDUS_API_KEY).toBeUndefined(); expect(env.ESSENSYS_API_KEY).toBeUndefined(); expect(env.SALTO_KS_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
