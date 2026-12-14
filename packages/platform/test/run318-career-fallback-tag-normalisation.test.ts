import { describe, expect, test } from "vitest";
import { extractCareerTags } from "../src/external-recs/career.ts";

describe("career-fallback-tag-normalisation", () => {
  test("career-fallback-tag-normalisation", () => {
    expect(extractCareerTags([], " Live Music ")).toEqual(["live_music"]);
    expect(extractCareerTags([], "chess")).toEqual(["chess"]);
    expect(extractCareerTags([], "  ")).toEqual([]);
  });
});
