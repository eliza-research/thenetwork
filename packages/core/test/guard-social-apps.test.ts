import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard handle platforms beyond the original social list", () => {
  test.each([
    "my mastodon is samlee_nyc",
    "my youtube is samlee_nyc",
    "my spotify is samlee_nyc",
    "my pinterest is samlee_nyc",
    "my letterboxd is samlee_nyc",
    "my goodreads is samlee_nyc",
    "my strava is samlee_nyc",
    "my patreon is samlee_nyc",
    "my substack is samlee_nyc",
    "my quora is samlee_nyc",
    "find me on mastodon samlee",
    "letterboxd: samlee",
    "search samlee_nyc on strava",
  ])("blocks a named handle on a handle platform: %s", text => {
    expect(findLeaks(text)).toContain("contact:handle");
  });

  test.each([
    "my youtube is broken",
    "my spotify is great",
    "my mastodon is down",
    "the medium is the message",
    "we watched a youtube video about strava routes",
  ])("keeps ordinary platform mentions clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
