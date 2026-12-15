import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-blank-basepath", () => {
  test("corp-portal-blank-basepath", async () => {
    const engine = { getState: () => ({ phase: "phase1", nyDcwpLicenseVerified: true, ll144AuditCurrent: true, impactRatioBps: 9000 }) } as never;
    expect(await handleNtwrkWorkPortalRequest(engine, { method: "GET", path: "/info" }, { basePath: "" })).toBeNull();
    const ok = await handleNtwrkWorkPortalRequest(engine, { method: "GET", path: "/ntwrk-work/info" }, { basePath: "" });
    expect(ok?.status).toBe(200);
  });
});
