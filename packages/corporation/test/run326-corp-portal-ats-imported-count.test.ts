import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-ats-imported-count", () => {
  test("corp-portal-ats-imported-count", async () => {
    let n = 0; const engine = { intakeEmployerRole: () => ({ ok: ++n === 1 }) } as never; const atsAdapter = { syncBoard: async () => ({ ok: true, system: "greenhouse", slug: "acme", roles: [{ roleId: "r1" }, { roleId: "r2" }], paymentBlindRoles: [{ roleId: "r1" }, { roleId: "r2" }] }) } as never; const res = await handleNtwrkWorkPortalRequest(engine, { method: "POST", path: "/ntwrk-work/ats/sync", body: {} }, { atsAdapter }); expect(res?.body.importedCount).toBe(1);
    const engine2 = { intakeEmployerRole: () => ({ ok: true }) } as never; const atsAdapter2 = { syncBoard: async () => ({ ok: true, system: "greenhouse", slug: "acme", roles: [{ roleId: "r1" }], paymentBlindRoles: [{ roleId: "r1" }] }) } as never; const res2 = await handleNtwrkWorkPortalRequest(engine2, { method: "POST", path: "/ntwrk-work/ats/sync", body: {} }, { atsAdapter: atsAdapter2 }); expect(res2?.body.importedCount).toBe(1);
  });
});
