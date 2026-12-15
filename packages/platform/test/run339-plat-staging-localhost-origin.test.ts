import { describe, expect, test } from "vitest";
import { stagingSiteOrigins } from "../src/apps.ts";

describe("plat-staging-localhost-origin", () => {
  test("plat-staging-localhost-origin", () => {
    const env = (origin: string) => ({ PLATFORM_ENV: "staging", STAGING_SITE_ORIGINS: JSON.stringify({ slop: origin }) });
    expect(() => stagingSiteOrigins(env("https://localhost:8443"))).toThrow();
    expect(() => stagingSiteOrigins(env("https://127.0.0.1:8443"))).toThrow();
    expect(() => stagingSiteOrigins(env("https://box.local"))).toThrow();
    expect(stagingSiteOrigins(env("https://staging.example.com"))).toEqual({ slop: "https://staging.example.com" });
  });
});
