import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-host-header-firewall", () => {
  test("corp-portal-host-header-firewall", async () => {
    const engine = { getState: () => ({ phase: "x", nyDcwpLicenseVerified: false, ll144AuditCurrent: false, impactRatioBps: 0 }) }; const res = await handleNtwrkWorkPortalRequest(engine as never, { method: "GET", path: "/ntwrk-work/info", headers: { host: "slop.date" } }); expect(res?.status).toBe(403);
    const ok = await handleNtwrkWorkPortalRequest(engine as never, { method: "GET", path: "/ntwrk-work/info", headers: { host: "ntwrk.work" } }); expect(ok?.status).toBe(200);
  });
});
