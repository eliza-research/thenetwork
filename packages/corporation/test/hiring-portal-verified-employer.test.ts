import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";
import { TreasuryEngine } from "../src/treasury.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

async function intake(body: Record<string, unknown>) {
  const clock = new SimClock(START_MS);
  const engine = new HiringComplianceEngine({ clock, treasury: new TreasuryEngine({ clock }) });
  const res = await handleNtwrkWorkPortalRequest(engine, {
    method: "POST",
    path: "/ntwrk-work/employers/intake",
    body: { roleId: "role_1", employerId: "emp_1", companyName: "Acme Labs", title: "Engineer", ...body },
  });
  expect(res?.status).toBe(201);
  return (res?.body.paymentBlindRole as { verifiedEmployer: boolean }).verifiedEmployer;
}

describe("ntwrk.work portal employer verification", () => {
  it("an intake that does not state verification is not a verified employer", async () => {
    expect(await intake({})).toBe(false);
  });

  it("a non-boolean verification claim is not a verified employer", async () => {
    expect(await intake({ verifiedEmployer: "yes" })).toBe(false);
  });

  it("an explicit verification assertion still records a verified employer", async () => {
    expect(await intake({ verifiedEmployer: true })).toBe(true);
  });
});
