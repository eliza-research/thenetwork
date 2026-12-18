import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpHiringCompliance.conformance.ts";
import type { Event, HiringComplianceState } from "../../gen/corpHiringCompliance.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0); // Monday

interface EngineSlot {
  engine: any;
  ageAuthority: any;
  candidateId: string;
}

let runtimePromise: Promise<{ SimClock: any; AgeAuthority: any; HiringComplianceEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpHiringCompliance driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/age-authority.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/hiring/engine.ts")).href),
    ]).then(([clockMod, ageMod, hiringMod]) => ({
      SimClock: clockMod.SimClock,
      AgeAuthority: ageMod.AgeAuthority,
      HiringComplianceEngine: hiringMod.HiringComplianceEngine,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, AgeAuthority, HiringComplianceEngine } = await loadRuntime();
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new HiringComplianceEngine({ clock, ageAuthority });
    slot = { engine, ageAuthority, candidateId: `cand_${key}` };
    slots.set(key, slot);
  }
  return slot;
}

export const driver: Driver<HiringComplianceState> = {
  async reset() {
    slots.clear();
    seq = 0;
  },

  async dispatch(key: string, event: Event) {
    const slot = await slotFor(key);
    const { engine, ageAuthority, candidateId } = slot;

    switch (event.type) {
      case "verifyDcwpLicense": {
        const res = engine.verifyNyDcwpLicense({
          licenseNumber: "NY-DCWP-2026-001",
          suretyBondNumber: "BOND-2026-001",
          verified: event.verified,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "recordLl144Audit": {
        const res = engine.recordLl144AuditDirect({
          auditorName: "Independent Bias Auditors LLC",
          auditCurrent: event.auditCurrent,
          impactRatioBps: event.impactRatioBps,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "billEmployer": {
        const id = ++seq;
        const res = engine.billEmployer({
          invoiceId: `inv_${id}`,
          employerId: `emp_${key}`,
          employerName: "Acme Enterprise Labs",
          kind: event.kind,
          amountCents: event.amountCents,
          feeBps: event.feeBps,
          senderBrand: event.brand,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "deliverAedtNotice": {
        const snap = ageAuthority.snapshot();
        const res = engine.deliverCandidateAedtNotice({
          candidateId,
          candidateAge: event.candidateAge,
          senderBrand: event.brand,
          jurisdiction: "nyc",
        });
        if (!res.ok) {
          ageAuthority.restore(snap);
          return "refused";
        }
        return "accepted";
      }

      case "advanceNoticeWindow": {
        const res = engine.advanceCandidateNoticeWindow(candidateId, {
          explicitBusinessDaysElapsed: event.businessDaysElapsed,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "optOutToHumanReview": {
        const res = engine.requestHumanAlternative(candidateId);
        return res.ok ? "accepted" : "refused";
      }

      case "matchCandidate": {
        const res = engine.recordCandidateMatch({
          candidateId,
          roleId: `role_${key}`,
          viaAedt: event.viaAedt,
          candidateFeeCents: event.candidateFeeCents,
          senderBrand: event.brand,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "resetCandidateSlot": {
        const res = engine.resetCandidateSlot(candidateId);
        return res.ok ? "accepted" : "refused";
      }
    }
  },

  async observe(key: string): Promise<HiringComplianceState> {
    const slot = await slotFor(key);
    return slot.engine.getState();
  },
};

export const options: Options<HiringComplianceState> = {
  keys: ["employer-a", "employer-b"],
  walks: 24,
  steps: 14,
};
