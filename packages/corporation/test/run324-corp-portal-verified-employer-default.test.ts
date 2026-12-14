import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-verified-employer-default", () => {
  test("corp-portal-verified-employer-default", async () => {
    let seen: { verifiedEmployer?: boolean } = {}; const engine = { intakeEmployerRole: (role: never) => { seen = role; return { ok: true, value: { role, paymentBlindDto: {} } }; }, getState: () => ({}) }; await handleNtwrkWorkPortalRequest(engine as never, { method: "POST", path: "/ntwrk-work/employers/intake", body: { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng" } }); expect(seen.verifiedEmployer).toBe(false);
    await handleNtwrkWorkPortalRequest(engine as never, { method: "POST", path: "/ntwrk-work/employers/intake", body: { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", verifiedEmployer: true } }); expect(seen.verifiedEmployer).toBe(true);
  });
});
