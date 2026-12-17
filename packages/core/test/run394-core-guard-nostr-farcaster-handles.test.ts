import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-nostr-farcaster-handles", () => {
  test("core-guard-nostr-farcaster-handles", () => {
    expect(findContactKinds("my nostr is samlee_nyc")).toContain("handle"); expect(findContactKinds("my farcaster is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("nostr is for books")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
