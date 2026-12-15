import { describe, expect, test } from "vitest";
import { CaseCard } from "../src/components/console/CaseCard.tsx";

describe("ui-casecard-blank-name", () => {
  test("ui-casecard-blank-name", () => {
    { const el = CaseCard({ row: { status: "CaseRowOpen", expanded: false, onHold: false, caseSending: false } as never, name: "   ", level: { tone: "warn", label: "watch" } as never, actionsShown: false, note: "", onNoteChange: () => {}, canLift: false, canClose: false, onLift: () => {}, onClose: () => {}, onToggle: () => {} }); expect(JSON.stringify(el)).toContain("Unnamed case"); }
    { const el = CaseCard({ row: { status: "CaseRowOpen", expanded: false, onHold: false, caseSending: false } as never, name: "Maya", level: { tone: "warn", label: "watch" } as never, actionsShown: false, note: "", onNoteChange: () => {}, canLift: false, canClose: false, onLift: () => {}, onClose: () => {}, onToggle: () => {} }); expect(JSON.stringify(el)).toContain("Maya"); }
  });
});
