import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("core-extract-maxtags-fractional", () => {
  test("core-extract-maxtags-fractional", () => {
    expect(extractTagsDeterministic("bouldering pottery movies", { lane: "Friend", isMinor: false, maxTags: 1.5 }).tags).toHaveLength(1);
    expect(extractTagsDeterministic("bouldering pottery movies", { lane: "Friend", isMinor: false, maxTags: 2 }).tags).toHaveLength(2);
  });
});
