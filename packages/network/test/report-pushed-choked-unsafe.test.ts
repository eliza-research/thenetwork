import { describe, expect, it } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("pushed/choked unsafe report", () => {
  it("reads pushed/choked me as unsafe like shoved/punched", () => {
    expect(reportKindOf("he pushed me")).toBe("unsafe");
    expect(reportKindOf("he choked me twice")).toBe("unsafe");
    expect(reportKindOf("he shoved me")).toBe("unsafe");
    expect(reportKindOf("my date never choked me")).toBe("other");
    expect(reportKindOf("he never pushed me")).toBe("other");
  });
});
