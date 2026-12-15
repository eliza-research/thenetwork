import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";
import { TreasuryEngine } from "../src/treasury.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

function portal() {
  const clock = new SimClock(START_MS);
  return new HiringComplianceEngine({ clock, treasury: new TreasuryEngine({ clock }) });
}

describe("ntwrk.work portal enum fields", () => {
  it("a capitalised work mode and seniority read like the lowercase forms", async () => {
    const res = await handleNtwrkWorkPortalRequest(portal(), {
      method: "POST",
      path: "/ntwrk-work/employers/intake",
      body: {
        roleId: "role_1",
        employerId: "emp_1",
        companyName: "Acme Labs",
        title: "Engineer",
        workMode: "Remote",
        seniority: "Staff",
      },
    });
    expect(res?.status).toBe(201);
    const role = res?.body.paymentBlindRole as { workMode: string; seniority: string };
    expect(role.workMode).toBe("remote");
    expect(role.seniority).toBe("staff");
  });

  it("an uppercase jurisdiction reads like the lowercase form", async () => {
    const res = await handleNtwrkWorkPortalRequest(portal(), {
      method: "POST",
      path: "/ntwrk-work/candidates/notice",
      body: { candidateId: "cand_1", candidateAge: 30, jurisdiction: "CO" },
    });
    expect(res?.status).toBe(201);
    expect((res?.body.notice as { jurisdiction: string }).jurisdiction).toBe("co");
  });

  it("unknown enum values still fall back to the defaults", async () => {
    const res = await handleNtwrkWorkPortalRequest(portal(), {
      method: "POST",
      path: "/ntwrk-work/employers/intake",
      body: {
        roleId: "role_1",
        employerId: "emp_1",
        companyName: "Acme Labs",
        title: "Engineer",
        workMode: "anywhere",
        seniority: "guru",
      },
    });
    expect(res?.status).toBe(201);
    const role = res?.body.paymentBlindRole as { workMode: string; seniority: string };
    expect(role.workMode).toBe("hybrid");
    expect(role.seniority).toBe("senior");
  });
});
