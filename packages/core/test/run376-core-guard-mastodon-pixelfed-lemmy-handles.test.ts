import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-mastodon-pixelfed-lemmy-handles", () => {
  test("core-guard-mastodon-pixelfed-lemmy-handles", () => {
    expect(findContactKinds("my mastodon is samlee_nyc")).toContain("handle"); expect(findContactKinds("my pixelfed is samlee_nyc")).toContain("handle"); expect(findContactKinds("my lemmy is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("mastodon is a social network")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
