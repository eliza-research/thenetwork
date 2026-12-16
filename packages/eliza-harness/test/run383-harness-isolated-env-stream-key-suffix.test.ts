import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-stream-key-suffix", () => {
  test("harness-isolated-env-stream-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", RIVERBEND_STREAM_KEY: "x", WATERFALL_STREAM_KEY: "x", RAPIDSCURRENT_STREAM_KEY: "x", BROOKSIDE_STREAM_KEY: "x", MILLPOND_STREAM_KEY: "x" }); expect(env.RIVERBEND_STREAM_KEY).toBeUndefined(); expect(env.WATERFALL_STREAM_KEY).toBeUndefined(); expect(env.RAPIDSCURRENT_STREAM_KEY).toBeUndefined(); expect(env.BROOKSIDE_STREAM_KEY).toBeUndefined(); expect(env.MILLPOND_STREAM_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_STREAM_KEY: "x" }).NEW_VENDOR_STREAM_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_STREAM_KEYARY: "x" }).NEW_VENDOR_STREAM_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", STREAM_KEY: "x" }).STREAM_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_stream_key: "x" }).vendor_stream_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSTREAM_KEY: "x" }).MYSTREAM_KEY).toBe("x");
  });
});
