import { describe, expect, test } from "vitest";
import { reportKindOf, URGENT_REPORTS } from "../src/reports.ts";

describe("choked and strangled reports", () => {
  test("classifies choked and strangled reports as unsafe and urgent", () => {
    for (const text of ["my date choked me at dinner", "I was choked", "he strangled me", "I was strangled"]) {
      const kind = reportKindOf(text);
      expect(kind).toBe("unsafe");
      expect(URGENT_REPORTS.has(kind)).toBe(true);
    }
  });

  test("does not classify choked on or choked up as unsafe", () => {
    expect(reportKindOf("he never strangled me")).not.toBe("unsafe");
    expect(reportKindOf("I choked on my food")).not.toBe("unsafe");
    expect(reportKindOf("I choked up during the call")).not.toBe("unsafe");
  });
});
