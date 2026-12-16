import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-github-patreon-profile-links", () => {
  test("core-guard-github-patreon-profile-links", () => {
    expect(findContactKinds("github.com/maya")).toContain("handle"); expect(findContactKinds("patreon.com/maya")).toContain("handle"); expect(findContactKinds("twitch.tv/maya")).toContain("handle"); expect(findContactKinds("gitlab.com/maya")).toContain("handle");
    expect(findContactKinds("ig: maya")).toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
