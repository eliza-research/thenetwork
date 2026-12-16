import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-livechat-keys", () => {
  test("harness-isolated-env-livechat-keys", () => {
    const env = isolatedEnv({ INTERCOM_ACCESS_TOKEN: "x", FRESHDESK_API_KEY: "x", TIDIO_API_KEY: "x", LIVECHAT_API_KEY: "x", OLARK_API_KEY: "x", KEEP_ME: "yes" }); expect(env["INTERCOM_ACCESS_TOKEN"]).toBeUndefined(); expect(env["FRESHDESK_API_KEY"]).toBeUndefined(); expect(env["TIDIO_API_KEY"]).toBeUndefined(); expect(env["LIVECHAT_API_KEY"]).toBeUndefined(); expect(env["OLARK_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
