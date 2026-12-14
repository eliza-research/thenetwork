import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

// spec/capitalLedger.md, "Participation credit needs eligible members and verified outcomes":
// "If only counterparts verified attendance, at least one eligible counterpart must be a confirmer."
describe("CapitalLedger attendance counterpart proof", () => {
  const attended = (counterparts: string[], confirmers: string[]) => {
    const ledger = new CapitalLedger();
    const t0 = Date.UTC(2026, 0, 1, 17);
    for (const member of ["owner", "counterpart", "outsider"]) {
      ledger.record({ id: `joined:${member}`, t: t0, type: "member_joined", member, age: 30 });
    }
    ledger.record({ id: "accepted", t: t0 + 1, type: "plan_accepted", member: "owner", planId: "plan", kind: "plan", startsAt: t0 + 86_400_000 });
    return ledger.record({
      id: "attended", t: t0 + 2, type: "plan_attended", member: "owner", planId: "plan",
      counterparts, verifiedBy: ["counterpart"], origin: "member", publicVenue: true, confirmers,
    });
  };

  it("does not credit counterpart-only proof confirmed by a non-counterpart", () => {
    expect(attended(["counterpart"], ["outsider"])).toHaveLength(0);
    expect(attended([], ["outsider"])).toHaveLength(0);
  });

  it("still credits when an eligible counterpart confirms", () => {
    const entries = attended(["counterpart"], ["outsider", "counterpart"]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ category: "attendance", amount: 2 });
  });
});
