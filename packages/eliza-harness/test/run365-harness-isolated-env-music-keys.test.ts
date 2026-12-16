import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-music-keys", () => {
  test("harness-isolated-env-music-keys", () => {
    const env = isolatedEnv({ SPOTIFY_CLIENT_SECRET: "x", SOUNDCLOUD_API_KEY: "x", BANDCAMP_API_KEY: "x", TIDAL_API_KEY: "x", DEEZER_API_KEY: "x", KEEP_ME: "yes" }); expect(env["SPOTIFY_CLIENT_SECRET"]).toBeUndefined(); expect(env["SOUNDCLOUD_API_KEY"]).toBeUndefined(); expect(env["BANDCAMP_API_KEY"]).toBeUndefined(); expect(env["TIDAL_API_KEY"]).toBeUndefined(); expect(env["DEEZER_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
