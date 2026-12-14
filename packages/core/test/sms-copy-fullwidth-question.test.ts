import { describe, expect, test } from "vitest";
import { clampSms, cleanPhrase, formatTopOneVenueSuggestion, styleViolations } from "../src/smsCopy.ts";

describe("smsCopy fullwidth question marks", () => {
  test("cleanPhrase strips ？ the same way it strips ? from interpolated copy", () => {
    expect(cleanPhrase("Cafe？ tonight?")).toBe("Cafe tonight");
  });

  test("a venue name carrying ？ does not make the rendered suggestion ask two questions", () => {
    const text = formatTopOneVenueSuggestion("Cafe？", "SoHo", "Friday");
    expect(text).toContain("Cafe in SoHo");
    expect(styleViolations(text)).toEqual([]);
  });

  test("clampSms keeps the question when truncating copy that ends in ？", () => {
    const out = clampSms(`${"a".repeat(400)}？`);
    expect(out.length).toBeLessThanOrEqual(360);
    expect(out.endsWith("...?")).toBe(true);
  });

  test("clampSms does not leave a ？ at the cut in front of the ellipsis", () => {
    const out = clampSms(`${"a".repeat(355)}？${"b".repeat(20)}？`);
    expect(out.endsWith("...?")).toBe(true);
    expect((out.match(/[?？]/g) ?? []).length).toBe(1);
  });
});
