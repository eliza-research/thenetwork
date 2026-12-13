import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

function bill(engine: HiringComplianceEngine, invoiceId?: string) {
  return engine.billEmployer({
    ...(invoiceId ? { invoiceId } : {}),
    employerId: "emp_acme",
    employerName: "Acme Labs",
    kind: "BillingFlatSaas",
    amountCents: 29_900,
  });
}

describe("hiring invoice auto-id collisions", () => {
  it("does not reissue an explicit invoice id on the next auto bill", () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });

    const explicit = bill(engine, "hire_inv_1");
    expect(explicit.ok).toBe(true);

    const auto = bill(engine);
    expect(auto.ok).toBe(true);
    if (auto.ok) expect(auto.invoice.invoiceId).toBe("hire_inv_2");

    const ids = engine.listInvoices().map((inv) => inv.invoiceId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("skips every taken auto id and still rejects an explicit duplicate", () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });

    expect(bill(engine, "hire_inv_1").ok).toBe(true);
    expect(bill(engine, "hire_inv_2").ok).toBe(true);

    const auto = bill(engine);
    expect(auto.ok).toBe(true);
    if (auto.ok) expect(auto.invoice.invoiceId).toBe("hire_inv_3");

    const dup = bill(engine, "hire_inv_2");
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe("DUPLICATE_INVOICE_ID");
  });
});
