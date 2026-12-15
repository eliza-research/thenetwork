import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-blank-fallback", () => {
  test("corp-portal-blank-fallback", async () => {
    const engine = { intakeEmployerRole: (role: any) => ({ ok: true, paymentBlindDto: role }) };
    const res: any = await handleNtwrkWorkPortalRequest(engine as never, { method: "POST", path: "/ntwrk-work/employers/intake", body: { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", city: "  ", department: "", canonicalUrl: " " } });
    expect(res.body.paymentBlindRole.city).toBe("nyc");
    expect(res.body.paymentBlindRole.department).toBe("engineering");
    expect(res.body.paymentBlindRole.canonicalUrl).toContain("/roles/r1");
    const res2: any = await handleNtwrkWorkPortalRequest(engine as never, { method: "POST", path: "/ntwrk-work/employers/intake", body: { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", city: "\u200B", department: "\u2060", canonicalUrl: " " } });
    expect(res2.body.paymentBlindRole.city).toBe("nyc");
    expect(res2.body.paymentBlindRole.department).toBe("engineering");
  });
});
