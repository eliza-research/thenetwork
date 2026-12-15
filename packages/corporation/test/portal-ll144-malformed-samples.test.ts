import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { handleNtwrkWorkPortalRequest, HiringComplianceEngine } from "../src/index.ts";

describe("ntwrk.work LL 144 audit samples", () => {
  it("rejects a null sample entry with 400 instead of throwing", async () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 10, 2, 14, 0, 0)) });
    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/compliance/ll144-audit",
      body: {
        auditorName: "Independent Bias Auditor",
        samples: [
          { groupLabel: "group-a", assessedCount: 100, selectedCount: 50 },
          null,
        ],
      },
    });
    expect(res?.status).toBe(400);
    expect(res?.body.ok).toBe(false);
    expect(res?.body.code).toBe("INVALID_LL144_AUDIT");
  });

  it("rejects a sample entry with missing counts instead of recording an empty audit", async () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 10, 2, 14, 0, 0)) });
    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/compliance/ll144-audit",
      body: {
        auditorName: "Independent Bias Auditor",
        samples: [{ groupLabel: "group-a" }],
      },
    });
    expect(res?.status).toBe(400);
    expect(res?.body.ok).toBe(false);
    expect(res?.body.code).toBe("INVALID_LL144_AUDIT");
  });

  it("rejects a sample entry with non-numeric counts instead of silently dropping the group", async () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 10, 2, 14, 0, 0)) });
    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/compliance/ll144-audit",
      body: {
        auditorName: "Independent Bias Auditor",
        samples: [
          { groupLabel: "group-a", assessedCount: 100, selectedCount: 50 },
          { groupLabel: "group-b", assessedCount: "100", selectedCount: 40 },
        ],
      },
    });
    expect(res?.status).toBe(400);
    expect(res?.body.ok).toBe(false);
    expect(res?.body.code).toBe("INVALID_LL144_AUDIT");
  });

  it.each(["", "  "])("rejects a sample entry with a blank groupLabel (%j) instead of recording a phantom group", async (groupLabel) => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 10, 2, 14, 0, 0)) });
    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/compliance/ll144-audit",
      body: {
        auditorName: "Independent Bias Auditor",
        samples: [
          { groupLabel, assessedCount: 100, selectedCount: 50 },
          { groupLabel: "group-b", assessedCount: 100, selectedCount: 40 },
        ],
      },
    });
    expect(res?.status).toBe(400);
    expect(res?.body.ok).toBe(false);
    expect(res?.body.code).toBe("INVALID_LL144_AUDIT");
  });

  it("still records an audit from well-formed samples", async () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 10, 2, 14, 0, 0)) });
    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/compliance/ll144-audit",
      body: {
        auditorName: "Independent Bias Auditor",
        samples: [
          { groupLabel: "group-a", assessedCount: 100, selectedCount: 50 },
          { groupLabel: "group-b", assessedCount: 100, selectedCount: 40 },
        ],
      },
    });
    expect(res?.status).toBe(201);
    expect(res?.body.ok).toBe(true);
  });
});
