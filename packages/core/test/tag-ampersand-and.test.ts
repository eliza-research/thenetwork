import { describe, expect, test } from "vitest";
import { canonicalizeTagInput, normalizeTagPhrase } from "../src/tags/canonicalize.ts";

describe("normalizeTagPhrase ampersand", () => {
  test("an ampersand reads as the word and, like the spelled form", () => {
    expect(normalizeTagPhrase("Dungeons and Dragons")).toBe("dungeons and dragons");
    expect(normalizeTagPhrase("Dungeons & Dragons")).toBe("dungeons and dragons");
    expect(canonicalizeTagInput("Dungeons & Dragons")?.tagId).toBe("interest:tabletop_rpg");
    expect(canonicalizeTagInput("Dungeons and Dragons")?.tagId).toBe("interest:tabletop_rpg");
  });
  test("an unknown ampersand phrase still resolves to nothing", () => {
    expect(canonicalizeTagInput("rock & roll")).toBeNull();
  });
});
