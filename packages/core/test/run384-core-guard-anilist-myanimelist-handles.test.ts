import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-anilist-myanimelist-handles", () => {
  test("core-guard-anilist-myanimelist-handles", () => {
    expect(findContactKinds("my anilist is samlee_nyc")).toContain("handle"); expect(findContactKinds("my myanimelist is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("anilist is for anime")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
