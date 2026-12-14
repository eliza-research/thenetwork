import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("capital-view-missed-reversed", () => {
  test("capital-view-missed-reversed", () => {
    const e = (id: string, category: string, sign: number, reverses?: string) => ({ id, category, sign, provenance: { counterparts: [], reverses } }) as never;
    expect(whatYouBuilt([e("1", "no_show", -1), e("2", "clawback", 1, "1")], { includeMisses: true })).not.toContain("missed");
  });
});
