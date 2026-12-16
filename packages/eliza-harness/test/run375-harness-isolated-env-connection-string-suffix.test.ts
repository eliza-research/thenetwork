import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-connection-string-suffix", () => {
  test("harness-isolated-env-connection-string-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SENTINEL_CONNECTION_STRING: "x", WATCHTOWER_CONNECTION_STRING: "x", LIGHTHOUSE_CONNECTION_STRING: "x", GUARDPOST_CONNECTION_STRING: "x", OUTPOST_CONNECTION_STRING: "x" }); expect(env.SENTINEL_CONNECTION_STRING).toBeUndefined(); expect(env.WATCHTOWER_CONNECTION_STRING).toBeUndefined(); expect(env.LIGHTHOUSE_CONNECTION_STRING).toBeUndefined(); expect(env.GUARDPOST_CONNECTION_STRING).toBeUndefined(); expect(env.OUTPOST_CONNECTION_STRING).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CONNECTION_STRING: "x" }).NEW_VENDOR_CONNECTION_STRING).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CONNECTION_STRINGARY: "x" }).NEW_VENDOR_CONNECTION_STRINGARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CONNECTION_STRING: "x" }).CONNECTION_STRING).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_connection_string: "x" }).vendor_connection_string).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCONNECTION_STRING: "x" }).MYCONNECTION_STRING).toBe("x");
  });
});
