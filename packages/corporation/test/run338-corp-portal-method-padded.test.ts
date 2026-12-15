import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-method-padded", () => {
  test("corp-portal-method-padded", async () => {
    const engine = { getState: () => ({ phase: "phase1", nyDcwpLicenseVerified: true, ll144AuditCurrent: true, impactRatioBps: 9000 }) } as never;
    const res = await handleNtwrkWorkPortalRequest(engine, { method: " get ", path: "/ntwrk-work/info" }); expect(res?.status).toBe(200);
    const miss = await handleNtwrkWorkPortalRequest(engine, { method: "POST", path: "/ntwrk-work/info" }); expect(miss?.status).toBe(404);
  });
});
