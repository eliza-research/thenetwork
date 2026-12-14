import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { handleNtwrkWorkPortalRequest, HiringComplianceEngine } from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

describe("hiring billing employer identity", () => {
  it("rejects a flat SaaS invoice with a blank employer id or name", () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });

    for (const identity of [
      { employerId: "", employerName: "Acme Labs" },
      { employerId: "emp_acme", employerName: "  " },
    ]) {
      const res = engine.billEmployer({
        ...identity,
        kind: "BillingFlatSaas",
        amountCents: 29_900,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_EMPLOYER_BILLING");
    }

    expect(engine.listInvoices()).toHaveLength(0);
    expect(engine.getState().activeSaasCents).toBe(0);
  });

  it("rejects a portal billing request that omits the employer identity", async () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });

    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/employers/billing",
      body: { kind: "BillingFlatSaas", amountCents: 29_900 },
    });

    expect(res?.status).toBe(400);
    expect(res?.body.code).toBe("INVALID_EMPLOYER_BILLING");
    expect(engine.listInvoices()).toHaveLength(0);
  });

  it("still bills an identified employer", () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });

    const res = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingFlatSaas",
      amountCents: 29_900,
    });

    expect(res.ok).toBe(true);
    expect(engine.listInvoices()).toHaveLength(1);
    expect(engine.getState().activeSaasCents).toBe(29_900);
  });
});
