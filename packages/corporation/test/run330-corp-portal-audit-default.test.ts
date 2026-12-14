import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-audit-default", () => {
  test("corp-portal-audit-default", async () => {
    let captured: Record<string, unknown> = {}; const engine = { recordLl144AuditFromSamples: (arg: Record<string, unknown>) => { captured = arg; return { ok: true, audit: {}, state: { phase: "x" } }; } }; await handleNtwrkWorkPortalRequest(engine as never, { method: "POST", path: "/ntwrk-work/compliance/ll144-audit", body: { samples: [] } }); expect(captured.auditCurrent).toBe(false);
    let captured2: Record<string, unknown> = {}; const engine2 = { recordLl144AuditFromSamples: (arg: Record<string, unknown>) => { captured2 = arg; return { ok: true, audit: {}, state: { phase: "x" } }; } }; await handleNtwrkWorkPortalRequest(engine2 as never, { method: "POST", path: "/ntwrk-work/compliance/ll144-audit", body: { samples: [], auditCurrent: true } }); expect(captured2.auditCurrent).toBe(true);
  });
});
