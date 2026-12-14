import { describe, expect, test } from "vitest";
import { toSpecFilterMode, toSpecProvenance } from "../src/tags/ontology.ts";

describe("tag filter mode and provenance spellings", () => {
  test("capitalised and padded modes keep their strength", () => {
    expect(toSpecFilterMode("Hard" as never)).toBe("FilterHard");
    expect(toSpecFilterMode(" SOFT " as never)).toBe("FilterSoft");
    expect(toSpecFilterMode("hard")).toBe("FilterHard");
    expect(toSpecFilterMode("info" as never)).toBe("FilterInfo");
  });

  test("hyphen, space and capital provenance spellings keep their source", () => {
    expect(toSpecProvenance("explicit-user" as never)).toBe("ProvenanceExplicit");
    expect(toSpecProvenance("Connected Source" as never)).toBe("ProvenanceConnected");
    expect(toSpecProvenance("VOUCHED" as never)).toBe("ProvenanceVouched");
    expect(toSpecProvenance("inferred" as never)).toBe("ProvenanceInferred");
    expect(toSpecProvenance("unknown" as never)).toBe("ProvenanceInferred");
  });
});
