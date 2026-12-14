import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("ntwrk.work sender header casing", () => {
  test.each([
    { "X-SENDER-DOMAIN": "slop.date" },
    { ORIGIN: "https://slop.date" },
    { "x-sender-domain": "ntwrk.work", Origin: "https://slop.date" },
    { Host: "slop.date" },
    { host: "slop.date:443" },
    { Host: "ntwrk.work", Origin: "https://slop.date" },
  ])("dating-brand sender under any casing is refused: %o", async (headers) => {
    const res = await handleNtwrkWorkPortalRequest({} as never,
      { method: "GET", path: "/ntwrk-work/info", headers });
    expect(res?.status).toBe(403);
    expect(res?.body.code).toBe("BRAND_ISOLATION_VIOLATION");
  });

  test("the portal's own Host passes the firewall", async () => {
    const engine = {
      getState: () => ({ phase: "phase1", nyDcwpLicenseVerified: false, ll144AuditCurrent: false, impactRatioBps: 0 }),
    };
    const res = await handleNtwrkWorkPortalRequest(engine as never,
      { method: "GET", path: "/ntwrk-work/info", headers: { Host: "ntwrk.work" } });
    expect(res?.status).toBe(200);
  });
});
