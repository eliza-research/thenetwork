import { describe, expect, test } from "vitest";
import { AuditRow } from "../src/components/console/AuditRow.tsx";

describe("ui-auditrow-blank-detail", () => {
  test("ui-auditrow-blank-detail", () => {
    { const el = AuditRow({ at: "10:00", actor: "staff1", roles: "  ", action: "read", ok: true, detail: "   ", detailTitle: " " }); expect(JSON.stringify(el)).not.toContain("   "); expect(JSON.stringify(el)).toContain("staff1"); }
    { const el = AuditRow({ at: "10:00", actor: "staff1", roles: "admin", action: "read", ok: true, detail: "member record" }); expect(JSON.stringify(el)).toContain("member record"); expect(JSON.stringify(el)).toContain("admin"); }
  });
});
