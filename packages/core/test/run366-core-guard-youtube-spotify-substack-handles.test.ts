import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-youtube-spotify-substack-handles", () => {
  test("core-guard-youtube-spotify-substack-handles", () => {
    expect(findContactKinds("my youtube is samlee_nyc")).toContain("handle"); expect(findContactKinds("find me on spotify as samlee_nyc")).toContain("handle"); expect(findContactKinds("my substack is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
