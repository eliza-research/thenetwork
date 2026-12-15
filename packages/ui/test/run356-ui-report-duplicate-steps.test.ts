import { describe, expect, test } from "vitest";
import { ReportCard } from "../src/components/console/ReportCard.tsx";

describe("ui-report-duplicate-steps", () => {
  test("ui-report-duplicate-steps", () => {
    { const out = JSON.stringify(ReportCard({ report: { reportSending: false }, expanded: true, onToggle: () => {}, kind: { tone: "warn", label: " " }, name: " ", steps: [{ step: "DismissStep", enabled: true }, { step: "DismissStep", enabled: true }], note: "", onNoteChange: () => {}, onAct: () => {} } as never)); expect(out).toContain("Unnamed member"); expect(out.match(/"Dismiss"/g)).toHaveLength(1); }
    { const out = JSON.stringify(ReportCard({ report: { reportSending: false }, expanded: true, onToggle: () => {}, kind: { tone: "warn", label: "Harassment" }, name: "Maya", steps: [{ step: "DismissStep", enabled: true }], note: "", onNoteChange: () => {}, onAct: () => {} } as never)); expect(out).toContain("Maya"); }
  });
});
