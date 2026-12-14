import { describe, expect, test } from "vitest";
import { evidenceTag } from "../src/judgeCommon.ts";

describe("eng-evidence-tag-confidence-clamp", () => {
  test("eng-evidence-tag-confidence-clamp", () => {
    expect(evidenceTag({ provenance: "said", confidence: Number.NaN } as never, 0)).toContain("conf 0");
    expect(evidenceTag({ provenance: "said", confidence: 2 } as never, 0)).toContain("conf 1"); expect(evidenceTag({ provenance: "said", confidence: 0.55 } as never, 0)).toContain("conf 0.55");
  });
});
