import { describe, expect, test } from "vitest";
import { buildReportSummary, renderMarkdownReport } from "./report.ts";
import { createEmptyState } from "./state.ts";

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function reportWithError(errorSummary: string): string {
  const summary = buildReportSummary([], createEmptyState(), "state.json");
  summary.failedCases.push({
    id: "LT-TEST-01",
    suite: "core",
    phase: 1,
    attempts: 1,
    errorSummary,
  });
  return renderMarkdownReport(summary);
}

describe("live-test markdown report table cells", () => {
  test("clipping an error summary never splits a character", () => {
    const md = reportWithError(`${"a".repeat(218)}\u{1F600} tail`);
    expect(md).not.toMatch(loneSurrogate);
  });

  test("a backslash before a pipe cannot reopen the cell", () => {
    const md = reportWithError("left \\| right");
    expect(md).toContain("left \\\\\\| right");
  });

  test("a plain pipe is still escaped once", () => {
    const md = reportWithError("left | right");
    expect(md).toContain("left \\| right");
  });
});
