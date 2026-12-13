import { describe, expect, test } from "vitest";
import { FRIENDS_ACTIVITY_TAGS, FRIENDSHIP_ACTIVITY_TAGS } from "../src/packs/friendship/vectors.ts";

describe("friendship activity tags are immutable", () => {
  test("tags cannot be added or removed through the export", () => {
    const tag = [...FRIENDSHIP_ACTIVITY_TAGS][0]!;
    expect(() => (FRIENDSHIP_ACTIVITY_TAGS as Set<string>).delete(tag)).toThrow();
    expect(() => (FRIENDSHIP_ACTIVITY_TAGS as Set<string>).add("work")).toThrow();
    expect(FRIENDSHIP_ACTIVITY_TAGS.has(tag)).toBe(true);
    expect(FRIENDS_ACTIVITY_TAGS).toBe(FRIENDSHIP_ACTIVITY_TAGS);
  });
});
