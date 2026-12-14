import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpTreasury.conformance.ts";
import type { Event, TreasuryState } from "../../gen/corpTreasury.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

type ObservedTreasury = Omit<TreasuryState, "peakHumanVoteBps" | "peakEntityVoteBps"> & {
  humanVoteCapIntact: boolean;
  entityVoteCapIntact: boolean;
};

interface EngineSlot {
  clock: { now(): number; set(ms: number): void };
  closedAtMs?: number;
  engine: any;
  ageAuthority: any;
}

let runtimePromise: Promise<{ SimClock: any; AgeAuthority: any; TreasuryEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpTreasury driver through scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/age-authority.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/treasury.ts")).href),
    ]).then(([clockMod, ageMod, trMod]) => ({
      SimClock: clockMod.SimClock,
      AgeAuthority: ageMod.AgeAuthority,
      TreasuryEngine: trMod.TreasuryEngine,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, AgeAuthority, TreasuryEngine } = await loadRuntime();
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    slot = { clock, engine: new TreasuryEngine({ clock, ageAuthority }), ageAuthority };
    slots.set(key, slot);
  }
  return slot;
}

function projectState(state: TreasuryState): ObservedTreasury {
  const { peakHumanVoteBps, peakEntityVoteBps, ...rest } = state;
  return {
    ...rest,
    humanVoteCapIntact: peakHumanVoteBps >= 0 && peakHumanVoteBps <= 50,
    entityVoteCapIntact: peakEntityVoteBps >= 0 && peakEntityVoteBps <= 500,
  };
}

export const driver: Driver<ObservedTreasury> = {
  async reset() {
    slots.clear();
    seq = 0;
  },

  async dispatch(key: string, event: Event) {
    const slot = await slotFor(key);
    const { engine, ageAuthority } = slot;

    switch (event.type) {
      case "meterCashflow": {
        const res = engine.meterCashflow(event.revenueCents, event.infraCostCents, event.activeMau);
        return res.ok ? "accepted" : "refused";
      }

      case "spendTreasury": {
        const res = engine.spend(event.amountCents, event.spendKind, {
          boardApproved: event.boardApproved,
          purposeTrustClear: event.purposeTrustClear,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "disbursePayout": {
        const snap = ageAuthority.snapshot();
        const res = engine.disbursePayout({
          recipientId: `rec_${++seq}`,
          recipientAge: 28,
          amountCents: event.amountCents,
          rail: event.rail,
          isUsResident: event.isUsResident,
          isOssContractor: event.isOssContractor,
          explicitOptIn: event.explicitOptIn,
        });
        if (!res.ok) ageAuthority.restore(snap);
        return res.ok ? "accepted" : "refused";
      }

      case "issuePoolUnits": {
        const snap = ageAuthority.snapshot();
        const cap = event.holderKind === "HumanHolder" ? 50 : 500;
        const cur: TreasuryState = engine.getState();
        const curPool = event.poolSide === "PatronPool" ? cur.patronPoolBps : cur.capitalPoolBps;

        // If any formal guard fails (minor, non-positive grant/vote, vote cap, or 50/50 pool cap),
        // route through TreasuryEngine.issueUnits so the real runtime enforces the refusal.
        if (
          event.grantBps <= 0 ||
          event.resultingVoteBps <= 0 ||
          event.resultingVoteBps > cap ||
          event.holderAge < 18 ||
          event.holderAge > 120 ||
          curPool + event.grantBps > 5000
        ) {
          const probeGrant = event.resultingVoteBps <= 0
            ? event.resultingVoteBps
            : event.resultingVoteBps > cap
              ? event.resultingVoteBps
              : event.grantBps;
          const res = engine.issueUnits({
            holderId: `holder_${++seq}`,
            poolSide: event.poolSide,
            holderKind: event.holderKind,
            holderAge: event.holderAge,
            grantBps: probeGrant,
          });
          if (!res.ok) ageAuthority.restore(snap);
          return res.ok ? "accepted" : "refused";
        }

        // Valid grant: distribute across distinct adult holders capped at resultingVoteBps per holder.
        let remaining = event.grantBps;
        const chunkCap = Math.min(cap, event.resultingVoteBps);
        while (remaining > 0) {
          const chunk = Math.min(remaining, chunkCap);
          const res = engine.issueUnits({
            holderId: `holder_${++seq}`,
            poolSide: event.poolSide,
            holderKind: event.holderKind,
            holderAge: event.holderAge,
            grantBps: chunk,
          });
          if (!res.ok) {
            ageAuthority.restore(snap);
            return "refused";
          }
          remaining -= chunk;
        }
        return "accepted";
      }

      case "castAssemblyVote": {
        const snap = ageAuthority.snapshot();
        const res = engine.castAssemblyVote({
          proposalId: "asm_1",
          voterId: `voter_${++seq}`,
          voterAge: event.voterAge,
          tenureDays: event.tenureDays,
          hasVerifiedIrlOrWork: event.hasVerifiedIrlOrWork,
          delegatedVoteBps: event.delegatedVoteBps,
          choice: "for",
        });
        if (!res.ok) ageAuthority.restore(snap);
        return res.ok ? "accepted" : "refused";
      }

      case "startOffering": {
        const res = engine.startOffering(event.track);
        return res.ok ? "accepted" : "refused";
      }

      case "closeOffering": {
        const res = engine.closeOffering();
        if (res.ok) slot.closedAtMs = res.closedAtMs;
        return res.ok ? "accepted" : "refused";
      }

      case "completeRule152Cooldown": {
        if (slot.closedAtMs !== undefined) {
          slot.clock.set(Math.max(slot.clock.now(), slot.closedAtMs + event.elapsedDays * 86_400_000));
        }
        const res = engine.completeCooldown();
        return res.ok ? "accepted" : "refused";
      }

      case "postDoubleEntry": {
        const res = engine.postDoubleEntry({
          fromAccount: event.fromAccount,
          toAccount: event.toAccount,
          entryCents: event.entryCents,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "accrueCommonsSurplus": {
        const res = engine.accrueCommonsSurplus({
          preTaxSurplusCents: event.preTaxSurplusCents,
          purposeTrustClear: event.purposeTrustClear,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "updateThrottle": {
        const res = engine.updateThrottle({
          rolling30dCogsPerMauCents: event.rolling30dCogsPerMauCents,
          runwayMonths: event.runwayMonths,
          tsEscalationBps: event.tsEscalationBps,
        });
        return res.ok ? "accepted" : "refused";
      }
    }
  },

  async observe(key: string): Promise<ObservedTreasury> {
    const slot = await slotFor(key);
    return projectState(slot.engine.getState());
  },
};

export const options: Options<ObservedTreasury> = {
  keys: ["treasury-a", "treasury-b"],
  walks: 24,
  steps: 12,
  view: projectState,
};
