import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("extractTagsDeterministic maxTags", () => {
  test("a sane cap still bounds extraction", () => {
    const out = extractTagsDeterministic("I love bouldering and pottery", { lane: "Friend", isMinor: false, maxTags: 1 });
    expect(out.tags.length).toBe(1);
  });
  test("a NaN cap falls back instead of extracting nothing", () => {
    const out = extractTagsDeterministic("I love bouldering and pottery", { lane: "Friend", isMinor: false, maxTags: Number.NaN });
    expect(out.tags.length).toBeGreaterThan(0);
  });
});
