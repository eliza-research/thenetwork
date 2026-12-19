import { describe, expect, it } from "vitest";
import { canonicalizeLegacyTag, canonicalizeTagInput } from "../src/tags/index.ts";

describe("canonicalizeLegacyTag colon/space spellings", () => {
  it("reads spaced facet/slug spellings as the canonical tag", () => {
    expect(canonicalizeLegacyTag("interest: trail_running")).toBe("interest:trail_running");
    expect(canonicalizeLegacyTag("interest : trail running")).toBe("interest:trail_running");
    expect(canonicalizeLegacyTag("lang: spanish")).toBe("language:spanish");
    expect(canonicalizeTagInput("interest: trail running")).toEqual({ tagId: "interest:trail_running" });
  });
  it("canonical spellings and unknowns are unchanged", () => {
    expect(canonicalizeLegacyTag("interest:trail_running")).toBe("interest:trail_running");
    expect(canonicalizeLegacyTag("lang:spanish")).toBe("language:spanish");
    expect(canonicalizeLegacyTag("interest: not_a_real_tag")).toBeNull();
  });
});
