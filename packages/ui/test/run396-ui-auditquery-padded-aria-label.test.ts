import { describe, expect, test } from "vitest";
import { auditQueryLabelOf } from "../src/components/console/AuditRow.tsx";

describe("ui-auditquery-padded-aria-label", () => {
  test("ui-auditquery-padded-aria-label", () => {
    expect(auditQueryLabelOf("  Audit search  ")).toBe("Audit search");
    expect(auditQueryLabelOf("   ")).toBeUndefined(); expect(auditQueryLabelOf(undefined)).toBeUndefined(); expect(auditQueryLabelOf("Audit search")).toBe("Audit search");
  });
});
