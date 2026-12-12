import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

function licensedEngine(): HiringComplianceEngine {
  const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });
  engine.verifyNyDcwpLicense({ licenseNumber: "NY-DCWP-2026-441", suretyBondNumber: "BOND-9901", verified: true });
  engine.recordLl144AuditFromSamples({
    auditorName: "FairHire Independent Audit Co",
    samples: [
      { groupLabel: "group_a", assessedCount: 100, selectedCount: 40 },
      { groupLabel: "group_b", assessedCount: 100, selectedCount: 36 },
    ],
  });
  return engine;
}

describe("billEmployer amount bounds", () => {
  it("refuses Infinity / unsafe placement amounts instead of throwing from the generated step", () => {
    const engine = licensedEngine();
    for (const amountCents of [Infinity, Number.MAX_SAFE_INTEGER + 1, NaN]) {
      const res = engine.billEmployer({
        employerId: "emp_acme", employerName: "Acme Labs",
        kind: "BillingBandedFlatPlacement", amountCents,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_BILLING_AMOUNT");
    }
    expect(engine.listInvoices()).toHaveLength(0);
    expect(engine.getState().placementBilledCents).toBe(0);
  });

  it("still bills a normal licensed placement", () => {
    const engine = licensedEngine();
    const res = engine.billEmployer({
      employerId: "emp_acme", employerName: "Acme Labs",
      kind: "BillingBandedFlatPlacement", amountCents: 500_000,
    });
    expect(res.ok).toBe(true);
    expect(engine.getState().placementBilledCents).toBe(500_000);
  });
});
