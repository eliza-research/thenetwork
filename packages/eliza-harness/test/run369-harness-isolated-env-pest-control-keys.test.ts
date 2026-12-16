import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-pest-control-keys", () => {
  test("harness-isolated-env-pest-control-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", FIELDROUTES_API_KEY: "x", BRIOSTACK_API_KEY: "x", GORILLADESK_API_KEY: "x", PESTROUTES_API_KEY: "x", SERVICEPRO_API_KEY: "x" }); expect(env.FIELDROUTES_API_KEY).toBeUndefined(); expect(env.BRIOSTACK_API_KEY).toBeUndefined(); expect(env.GORILLADESK_API_KEY).toBeUndefined(); expect(env.PESTROUTES_API_KEY).toBeUndefined(); expect(env.SERVICEPRO_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
