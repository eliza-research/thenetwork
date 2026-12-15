import { describe, expect, test } from "vitest";
import { auditColumns } from "../src/components/console/AuditRow.tsx";

describe("ui-audit-columns-frozen", () => {
  test("ui-audit-columns-frozen", () => {
    expect(Object.isFrozen(auditColumns)).toBe(true); expect(Object.isFrozen(auditColumns[0])).toBe(true);
    expect(auditColumns.map(c => c.key)).toEqual(["at", "actor", "action", "target", "result"]);
  });
});
