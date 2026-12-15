import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("singular mover tag", () => {
  it("canonicalizes 'mover' like 'movers'", () => {
    expect(canonicalizeTagInput("mover")).toEqual({ tagId: "service_type:moving_help" });
    expect(canonicalizeTagInput("movers")).toEqual({ tagId: "service_type:moving_help" });
  });

  it("extracts a moving-help tag from a singular mover ask", () => {
    const { tags } = extractTagsDeterministic("looking for a mover this Saturday", {
      lane: "Gig",
      isMinor: false,
    });
    expect(tags.map((t) => t.tagId)).toContain("service_type:moving_help");
  });
});
