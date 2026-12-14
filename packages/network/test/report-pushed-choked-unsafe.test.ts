import { describe, expect, it } from "vitest";
import { checkInReport, reportKindOf, statesImmediateDanger, URGENT_REPORTS } from "../src/reports.ts";

describe("pushed/choked unsafe report", () => {
  it("reads pushed/choked me as unsafe like shoved/punched", () => {
    expect(reportKindOf("he pushed me")).toBe("unsafe");
    expect(reportKindOf("he choked me twice")).toBe("unsafe");
    expect(reportKindOf("he shoved me")).toBe("unsafe");
    expect(reportKindOf("my date never choked me")).toBe("other");
    expect(reportKindOf("he never pushed me")).toBe("other");
  });

  it("reads present, progressive and passive choking or strangling as urgent unsafe", () => {
    for (const text of ["My date choked me.", "he strangled me", "he is choking me", "she is strangling me", "he chokes me", "he strangles me", "I was choked", "I got strangled"]) {
      const kind = reportKindOf(text);
      expect(kind, text).toBe("unsafe");
      expect(URGENT_REPORTS.has(kind), text).toBe(true);
    }
    expect(statesImmediateDanger("he is choking me")).toBe(true);
    expect(statesImmediateDanger("she is strangling me")).toBe(true);
  });

  it("does not read choking or strangling idioms with no object as a report", () => {
    for (const text of ["I choked when he asked about my ex", "I almost choked laughing", "the wings made me choke", "I could strangle him for being late", "I choked on my food", "I choked up during the call", "I was choked up", "she choked back tears"]) {
      expect(reportKindOf(text), text).not.toBe("unsafe");
      expect(checkInReport(text), text).toBeUndefined();
    }
  });
});
