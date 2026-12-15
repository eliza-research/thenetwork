import { describe, expect, test } from "vitest";
import { canonicalizeTagInput, extractTagsDeterministic } from "../src/tags/index.ts";

describe("gardening tag aliases", () => {
  test("common gardening phrasings canonicalize to interest:gardening", () => {
    for (const phrase of [
      "houseplant",
      "houseplants",
      "gardener",
      "gardeners",
      "community garden",
      "plant mom",
      "plant dad",
      "plant parent",
    ]) {
      expect(canonicalizeTagInput(phrase)?.tagId).toBe("interest:gardening");
    }
  });

  test("deterministic extraction tags a gardener / community garden mention", () => {
    for (const text of [
      "I am a gardener",
      "I volunteer at a community garden",
      "plant mom here",
      "I have a houseplant",
    ]) {
      const result = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(result.tags.map(tag => tag.tagId)).toContain("interest:gardening");
    }
  });

  test("a beer garden mention does not become a gardening interest", () => {
    const result = extractTagsDeterministic("meet at the beer garden", {
      lane: "Friend",
      isMinor: false,
    });
    expect(result.tags.map(tag => tag.tagId)).not.toContain("interest:gardening");
  });
});
