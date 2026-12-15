import { describe, expect, test } from "vitest";
import { RequestRow } from "../src/components/console/RequestRow.tsx";

describe("ui-requestrow-blank-label", () => {
  test("ui-requestrow-blank-label", () => {
    { const el = RequestRow({ opened: "10:00", member: "Maya", label: "   ", detail: " ", outcome: "OpenOutcome", outcomeLabel: " ", tries: 1, age: "1h" }); const s = JSON.stringify(el); expect(s).toContain("request"); expect(s).toContain("unknown"); expect(s).not.toContain(" · "); }
    { const el = RequestRow({ opened: "10:00", member: "Maya", label: "dinner plans", detail: "plans", outcome: "OpenOutcome", outcomeLabel: "open", tries: 1, age: "1h" }); const s = JSON.stringify(el); expect(s).toContain("dinner plans"); expect(s).toContain("open"); }
  });
});
