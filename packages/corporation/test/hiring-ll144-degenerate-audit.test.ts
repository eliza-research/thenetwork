import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { TreasuryEngine } from "../src/treasury.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

function engine() {
  const clock = new SimClock(START_MS);
  return new HiringComplianceEngine({ clock, treasury: new TreasuryEngine({ clock }) });
}

describe("LL 144 audit from samples needs a real comparison", () => {
  it("a single demographic group is not a four-fifths audit", () => {
    const e = engine();
    const res = e.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [{ groupLabel: "group_a", assessedCount: 100, selectedCount: 40 }],
    });
    expect(res.ok).toBe(false);
    expect(e.getState().ll144AuditCurrent).toBe(false);
  });

  it("two samples of the same group are still one group", () => {
    const e = engine();
    const res = e.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [
        { groupLabel: "group_a", assessedCount: 100, selectedCount: 40 },
        { groupLabel: "group_a", assessedCount: 50, selectedCount: 20 },
      ],
    });
    expect(res.ok).toBe(false);
    expect(e.getState().ll144AuditCurrent).toBe(false);
  });

  it("no selections in any group is not a compliant audit", () => {
    const e = engine();
    const res = e.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [
        { groupLabel: "group_a", assessedCount: 100, selectedCount: 0 },
        { groupLabel: "group_b", assessedCount: 100, selectedCount: 0 },
      ],
    });
    expect(res.ok).toBe(false);
    expect(e.getState().ll144AuditCurrent).toBe(false);
  });

  it("all-invalid samples do not record a current audit", () => {
    const e = engine();
    const res = e.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [{ groupLabel: "group_a", assessedCount: 0, selectedCount: 0 }],
    });
    expect(res.ok).toBe(false);
    expect(e.getState().ll144AuditCurrent).toBe(false);
  });

  it("two compared groups with selections still record the audit", () => {
    const e = engine();
    const res = e.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [
        { groupLabel: "group_a", assessedCount: 100, selectedCount: 40 },
        { groupLabel: "group_b", assessedCount: 100, selectedCount: 36 },
      ],
    });
    expect(res.ok).toBe(true);
    expect(e.getState().ll144AuditCurrent).toBe(true);
  });
});
