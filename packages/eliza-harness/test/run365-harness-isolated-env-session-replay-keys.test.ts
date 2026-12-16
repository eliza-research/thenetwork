import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-session-replay-keys", () => {
  test("harness-isolated-env-session-replay-keys", () => {
    const env = isolatedEnv({ HEAP_API_KEY: "x", FULLSTORY_API_KEY: "x", HOTJAR_API_KEY: "x", LOGROCKET_API_KEY: "x", SMARTLOOK_API_KEY: "x", KEEP_ME: "yes" }); expect(env["HEAP_API_KEY"]).toBeUndefined(); expect(env["FULLSTORY_API_KEY"]).toBeUndefined(); expect(env["HOTJAR_API_KEY"]).toBeUndefined(); expect(env["LOGROCKET_API_KEY"]).toBeUndefined(); expect(env["SMARTLOOK_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
