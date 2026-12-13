import { describe, expect, test } from "vitest";
import { DEFAULT_CITY_YOUTUBE_CHANNELS, DEFAULT_NYC_SUBREDDITS, defaultYoutubeChannelIdsForCity } from "../src/discovery.ts";

describe("discovery defaults freeze", () => {
  test("the subreddit list and channel table are frozen", () => {
    expect(Object.isFrozen(DEFAULT_NYC_SUBREDDITS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CITY_YOUTUBE_CHANNELS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CITY_YOUTUBE_CHANNELS.nyc)).toBe(true);
    expect(() => (DEFAULT_NYC_SUBREDDITS as string[]).push("spam")).toThrow();
    expect(defaultYoutubeChannelIdsForCity("nyc")).toContain("UCnycstreetvox01");
  });
});
