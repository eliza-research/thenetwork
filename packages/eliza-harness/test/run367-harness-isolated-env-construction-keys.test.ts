import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-construction-keys", () => {
  test("harness-isolated-env-construction-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PROCORE_API_KEY: "x", AUTODESK_CONSTRUCTION_API_KEY: "x", BUILDERTREND_API_KEY: "x", COCONSTRUCT_API_KEY: "x", STACK_CONSTRUCTION_API_KEY: "x" }); expect(env.PROCORE_API_KEY).toBeUndefined(); expect(env.AUTODESK_CONSTRUCTION_API_KEY).toBeUndefined(); expect(env.BUILDERTREND_API_KEY).toBeUndefined(); expect(env.COCONSTRUCT_API_KEY).toBeUndefined(); expect(env.STACK_CONSTRUCTION_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
