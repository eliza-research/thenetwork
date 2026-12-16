import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-veterinary-keys", () => {
  test("harness-isolated-env-veterinary-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", IDEXX_API_KEY: "x", EZYVET_API_KEY: "x", VETSPIRE_API_KEY: "x", SHEPHERD_VET_API_KEY: "x", PROVET_API_KEY: "x" }); expect(env.IDEXX_API_KEY).toBeUndefined(); expect(env.EZYVET_API_KEY).toBeUndefined(); expect(env.VETSPIRE_API_KEY).toBeUndefined(); expect(env.SHEPHERD_VET_API_KEY).toBeUndefined(); expect(env.PROVET_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
