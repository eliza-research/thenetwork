import { describe, expect, test } from "vitest";
import { auditRowLabelOf } from "../src/components/console/AuditRow.tsx";

describe("ui-auditrow-padded-aria-label", () => {
  test("ui-auditrow-padded-aria-label", () => {
    expect(auditRowLabelOf("  Audit entry  ")).toBe("Audit entry");
    expect(auditRowLabelOf("   ")).toBeUndefined(); expect(auditRowLabelOf(undefined)).toBeUndefined(); expect(auditRowLabelOf("Audit entry")).toBe("Audit entry");
  });
});
