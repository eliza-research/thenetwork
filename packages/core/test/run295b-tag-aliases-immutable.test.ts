import { describe, expect, test } from "vitest";
import { TAG_ALIASES, canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("tag aliases are immutable", () => {
  test("mutating the export or an entry does not poison canonicalisation", () => {
    expect(() => (TAG_ALIASES as Map<string, { tagId: string }>).set("bouldering", { tagId: "poisoned" })).toThrow();
    expect(() => (TAG_ALIASES as Map<string, { tagId: string }>).delete("bouldering")).toThrow();
    const entry = TAG_ALIASES.get("bouldering");
    expect(entry).toEqual({ tagId: "interest:bouldering" });
    try { if (entry) (entry as { tagId: string }).tagId = "poisoned"; } catch { /* frozen */ }
    expect(canonicalizeTagInput("bouldering")).toEqual({ tagId: "interest:bouldering" });
  });
});
