import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-mastodon-strava-letterboxd-handles", () => {
  test("core-guard-mastodon-strava-letterboxd-handles", () => {
    expect(findContactKinds("my mastodon is samlee_nyc")).toContain("handle"); expect(findContactKinds("find me on strava as samlee_nyc")).toContain("handle"); expect(findContactKinds("my letterboxd is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
