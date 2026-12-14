import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { handleNtwrkWorkPortalRequest, HiringComplianceEngine, TreasuryEngine } from "../src/index.ts";

const intake = (body: Record<string, unknown>) => {
  const clock = new SimClock(Date.UTC(2026, 10, 2, 14));
  const engine = new HiringComplianceEngine({ clock, treasury: new TreasuryEngine({ clock }) });
  return handleNtwrkWorkPortalRequest(engine, {
    method: "POST", path: "/ntwrk-work/employers/intake",
    body: { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Analyst", ...body },
  });
};

describe("ntwrk.work portal role intake", () => {
  test("canonical values still parse", async () => {
    const res = await intake({ workMode: "remote", seniority: "staff", requiredSkills: ["sql"], compMinCents: 100, compMaxCents: 200 });
    expect(res?.status).toBe(201);
    expect(res?.body.paymentBlindRole.workMode).toBe("remote");
    expect(res?.body.paymentBlindRole.seniority).toBe("staff");
  });
  test("capitalized work mode and seniority are read, skills dedupe", async () => {
    const res = await intake({ workMode: "Remote", seniority: "Staff", requiredSkills: [" SQL ", "sql", "Python", "python"], niceSkills: ["Go", "go"] });
    expect(res?.status).toBe(201);
    expect(res?.body.paymentBlindRole.workMode).toBe("remote");
    expect(res?.body.paymentBlindRole.seniority).toBe("staff");
    expect(res?.body.paymentBlindRole.requiredSkills).toEqual(["SQL", "Python"]);
    expect(res?.body.paymentBlindRole.niceSkills).toEqual(["Go"]);
  });
  test("reversed, negative or fractional compensation is rejected", async () => {
    for (const comp of [{ compMinCents: 200, compMaxCents: 100 }, { compMinCents: -1, compMaxCents: 100 }, { compMinCents: 100.5, compMaxCents: 200 }]) {
      const res = await intake(comp);
      expect(res?.status).toBe(400);
    }
  });
});
