import { describe, expect, test } from "vitest";
import { auditRowTextOf } from "../src/components/console/AuditRow.tsx";

describe("ui-auditrow-padded-detail-roles", () => {
  test("ui-auditrow-padded-detail-roles", () => {
    expect(auditRowTextOf("  refused  ")).toBe("refused"); expect(auditRowTextOf("  admin  ")).toBe("admin");
    expect(auditRowTextOf("   ")).toBeUndefined(); expect(auditRowTextOf(undefined)).toBeUndefined(); expect(auditRowTextOf("refused")).toBe("refused");
  });
});
