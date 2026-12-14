import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-enum-case", () => {
  test("corp-portal-enum-case", () => {
    const engine = { intakeEmployerRole: (role: Record<string, unknown>) => ({ ok: true, paymentBlindDto: role }) };
    const res = await handleNtwrkWorkPortalRequest(engine as never, { method: "POST", path: "/ntwrk-work/employers/intake", body: { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", workMode: "Remote", seniority: "Staff" } });
    expect(res?.status).toBe(201);
    expect(res?.body.paymentBlindRole).toMatchObject({ workMode: "remote", seniority: "staff" });
  });
});
