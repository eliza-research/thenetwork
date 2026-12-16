import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-twitch-substack-patreon-handles", () => {
  test("core-guard-twitch-substack-patreon-handles", () => {
    expect(findContactKinds("my twitch is samlee_nyc")).toContain("handle"); expect(findContactKinds("my substack is samlee_nyc")).toContain("handle"); expect(findContactKinds("my patreon is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
    expect(findContactKinds("my eye twitch is bad today")).toEqual([]);
    expect(findContactKinds("streaming on twitch tonight")).toEqual([]);
    expect(findContactKinds("a nervous twitch")).toEqual([]);
  });
});
