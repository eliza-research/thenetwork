import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-video-keys", () => {
  test("harness-isolated-env-video-keys", () => {
    const env = isolatedEnv({ VIMEO_ACCESS_TOKEN: "x", WISTIA_API_KEY: "x", BRIGHTCOVE_API_KEY: "x", MUX_TOKEN_SECRET: "x", CLOUDFLARE_STREAM_API_TOKEN: "x", KEEP_ME: "yes" }); expect(env["VIMEO_ACCESS_TOKEN"]).toBeUndefined(); expect(env["WISTIA_API_KEY"]).toBeUndefined(); expect(env["BRIGHTCOVE_API_KEY"]).toBeUndefined(); expect(env["MUX_TOKEN_SECRET"]).toBeUndefined(); expect(env["CLOUDFLARE_STREAM_API_TOKEN"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
