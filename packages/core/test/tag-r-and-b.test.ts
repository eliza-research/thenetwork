import { describe, expect, test } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("canonicalizeTagInput R&B", () => {
  test("R&B spellings resolve like rnb", () => {
    expect(canonicalizeTagInput("rnb")?.tagId).toBe("music_type:hip_hop_rnb");
    expect(canonicalizeTagInput("R&B")?.tagId).toBe("music_type:hip_hop_rnb");
    expect(canonicalizeTagInput("r and b")?.tagId).toBe("music_type:hip_hop_rnb");
    expect(canonicalizeTagInput("hip hop")?.tagId).toBe("music_type:hip_hop_rnb");
  });
  test("unrelated phrases do not resolve to it", () => {
    expect(canonicalizeTagInput("rock")?.tagId).not.toBe("music_type:hip_hop_rnb");
  });
});
