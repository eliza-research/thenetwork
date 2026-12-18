import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpMissions.conformance.ts";
import type { Event, MissionRecord } from "../../gen/corpMissions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

const INITIAL_MISSION: MissionRecord = {
  phase: "MissionOpen",
  tier: "Tier1Immediate",
  proofKind: "ProofPhotoOnly",
  outcomeVerified: false,
  promoterAdult: false,
  isVoipLine: false,
  ftcDisclosed: false,
  sentimentConditioned: false,
  w9OnFile: false,
  retentionDays: 0,
  pendingRewardCents: 0,
  paidCents: 0,
  tier1CashCents: 0,
  photoOnlyCashCents: 0,
  voipPayoutCents: 0,
  lifetimePaidCents: 0,
};

type ObservedMission = Omit<MissionRecord, "retentionDays"> & {
  retentionTierReached: 0 | 7 | 14 | 30;
};

function projectMission(m: MissionRecord): ObservedMission {
  const { retentionDays, ...rest } = m;
  const retentionTierReached: 0 | 7 | 14 | 30 =
    retentionDays >= 30 ? 30 : retentionDays >= 14 ? 14 : retentionDays >= 7 ? 7 : 0;
  return { ...rest, retentionTierReached };
}

interface EngineSlot {
  engine: any;
  ageAuthority: any;
  campaignId: string;
  proofId?: string;
  readyForNextMission: boolean;
  lastVestDays: number;
}

let runtimePromise: Promise<{ SimClock: any; Rng: any; AgeAuthority: any; MissionsEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpMissions driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/core/src/rng.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/age-authority.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/missions.ts")).href),
    ]).then(([clockMod, rngMod, ageMod, msnMod]) => ({
      SimClock: clockMod.SimClock,
      Rng: rngMod.Rng,
      AgeAuthority: ageMod.AgeAuthority,
      MissionsEngine: msnMod.MissionsEngine,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, Rng, AgeAuthority, MissionsEngine } = await loadRuntime();
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new MissionsEngine({
      clock,
      rng: new Rng(`corp-missions-${key}`),
      ageAuthority,
    });
    const camp = engine.createCampaign({
      title: `Mission Campaign ${key}`,
      city: "nyc",
      tier1PayoutCents: 0,
    });
    slot = {
      engine,
      ageAuthority,
      campaignId: camp.campaign.campaignId,
      readyForNextMission: false,
      lastVestDays: 0,
    };
    slots.set(key, slot);
  }
  return slot;
}

export const driver: Driver<ObservedMission> = {
  async reset() {
    slots.clear();
    seq = 0;
  },

  async dispatch(key: string, event: Event) {
    const slot = await slotFor(key);
    const { engine, ageAuthority } = slot;
    const current: MissionRecord = engine.getPromoterState(key);

    switch (event.type) {
      case "submitMissionProof": {
        const isOpen = current.phase === "MissionOpen" || slot.readyForNextMission;
        if (!isOpen) return "refused";
        const snap = ageAuthority.snapshot();
        const id = ++seq;
        const res = engine.submitProof({
          proofId: `prf_${id}`,
          campaignId: slot.campaignId,
          promoterId: key,
          promoterAge: event.promoterAge,
          phoneNumber: "+12125550199",
          phoneLineType: event.isVoipLine ? "voip" : "mobile",
          isVoipLine: event.isVoipLine,
          ftcDisclosed: event.ftcDisclosed,
          sentimentConditioned: event.sentimentConditioned,
          proofKind: event.proofKind,
          city: event.isCaliforniaCity ? "sf" : "nyc",
          w2AgencyRouted: event.w2AgencyRouted,
          payoutRail: event.rail,
          qrCode: `QR-${id}`,
          nonce: `N-${id}`,
          mediaHash: `M-${id}`,
          missionRewardCents: event.missionRewardCents,
        });
        if (!res.ok) {
          ageAuthority.restore(snap);
          return "refused";
        }
        slot.proofId = res.proof.proofId;
        slot.readyForNextMission = false;
        slot.lastVestDays = 0;
        return "accepted";
      }

      case "vestD7": {
        if (!slot.proofId || slot.readyForNextMission || current.phase !== "MissionProofSubmitted") {
          return "refused";
        }
        if (!event.retainedActive || event.daysElapsed < 7) {
          const res = engine.vestProof(slot.proofId, {
            retainedActive: event.retainedActive,
            explicitDaysElapsed: event.daysElapsed,
            irlCheckInVerified: event.irlCheckInVerified,
            invoiceCleared: event.invoiceCleared,
            dtmfCallbackVerified: event.dtmfCallbackVerified,
          });
          return res.ok ? "accepted" : "refused";
        }
        // Pass 7 so MissionsEngine steps solely to Tier2D7Verified without auto-cascading D14/D30.
        const res = engine.vestProof(slot.proofId, {
          retainedActive: true,
          explicitDaysElapsed: 7,
          irlCheckInVerified: event.irlCheckInVerified,
          invoiceCleared: event.invoiceCleared,
          dtmfCallbackVerified: event.dtmfCallbackVerified,
        });
        if (!res.ok) return "refused";
        slot.lastVestDays = event.daysElapsed;
        return "accepted";
      }

      case "vestD14": {
        if (!slot.proofId || slot.readyForNextMission || current.phase !== "MissionVestedD7") {
          return "refused";
        }
        if (!event.retainedActive || event.daysElapsed < 14 || event.daysElapsed < slot.lastVestDays) {
          return "refused";
        }
        // Pass 14 so MissionsEngine steps solely to Tier3D14Retained without auto-cascading D30.
        const res = engine.vestProof(slot.proofId, { retainedActive: true, explicitDaysElapsed: 14 });
        if (!res.ok) return "refused";
        slot.lastVestDays = event.daysElapsed;
        return "accepted";
      }

      case "vestD30": {
        if (!slot.proofId || slot.readyForNextMission || current.phase !== "MissionVestedD14") {
          return "refused";
        }
        if (!event.retainedActive || event.daysElapsed < 30 || event.daysElapsed < slot.lastVestDays) {
          return "refused";
        }
        const res = engine.vestProof(slot.proofId, { retainedActive: true, explicitDaysElapsed: event.daysElapsed });
        if (!res.ok) return "refused";
        slot.lastVestDays = event.daysElapsed;
        return "accepted";
      }

      case "releaseMissionPayout": {
        if (!slot.proofId || slot.readyForNextMission) return "refused";
        const res = engine.releasePayout(slot.proofId, {
          w9OnFile: event.w9OnFile,
          explicitDaysSinceVested: event.daysSinceVested,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "revokeMission": {
        if (!slot.proofId || slot.readyForNextMission) return "refused";
        const res = engine.revokeProof(slot.proofId);
        return res.ok ? "accepted" : "refused";
      }

      case "startNextMission": {
        if ((current.phase !== "MissionPaid" && current.phase !== "MissionRevoked") || slot.readyForNextMission) {
          return "refused";
        }
        slot.readyForNextMission = true;
        slot.proofId = undefined;
        slot.lastVestDays = 0;
        return "accepted";
      }
    }
  },

  async observe(key: string): Promise<ObservedMission> {
    const slot = await slotFor(key);
    const raw: MissionRecord = slot.engine.getPromoterState(key);
    if (slot.readyForNextMission) {
      return projectMission({
        ...INITIAL_MISSION,
        w9OnFile: raw.w9OnFile,
        lifetimePaidCents: raw.lifetimePaidCents,
      });
    }
    return projectMission({ ...raw, retentionDays: slot.lastVestDays });
  },
};

export const options: Options<ObservedMission> = {
  keys: ["promoter-a", "promoter-b"],
  walks: 24,
  steps: 12,
  view: projectMission,
};
