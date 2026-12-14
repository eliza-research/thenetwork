import { describe, expect, test } from "vitest";
import { stagedCalendarTarget } from "./calendar.ts";

const env = {
  PLATFORM_ENV: "staging",
  STAGING_SITE_ORIGINS: JSON.stringify({ slop: "https://stage.example.com" }),
};

describe("stagedCalendarTarget", () => {
  test("the configured staging origin is ready in its equivalent spellings", () => {
    for (const selected of [
      "https://stage.example.com",
      "https://stage.example.com/",
      "https://STAGE.example.com:443/",
      "https://stage.example.com./",
    ]) {
      expect(stagedCalendarTarget({ ...env, LIVE_TEST_SITE_URL: selected })).toEqual({
        kind: "ready",
        app: "slop",
        origin: "https://stage.example.com",
      });
    }
  });

  test("a different or decorated origin stays blocked", () => {
    for (const selected of [
      "https://other.example.com",
      "https://stage.example.com.evil.example.com",
      "https://stage.example.com/path",
      "https://stage.example.com/?x=1",
      "https://user@stage.example.com",
      "http://stage.example.com",
      "https://stage.example.com:8443",
    ]) {
      expect(stagedCalendarTarget({ ...env, LIVE_TEST_SITE_URL: selected }).kind).toBe("blocked");
    }
  });
});
