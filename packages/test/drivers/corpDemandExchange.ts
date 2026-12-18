import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpDemandExchange.conformance.ts";
import type { DemandExchangeState, Event } from "../../gen/corpDemandExchange.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

interface EngineSlot {
  engine: any;
  ageAuthority: any;
  activeOfferId?: string;
  activeMemberId?: string;
}

let runtimePromise: Promise<{ SimClock: any; Rng: any; AgeAuthority: any; DemandExchangeEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpDemandExchange driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/core/src/rng.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/age-authority.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/demand-exchange.ts")).href),
    ]).then(([clockMod, rngMod, ageMod, dexMod]) => ({
      SimClock: clockMod.SimClock,
      Rng: rngMod.Rng,
      AgeAuthority: ageMod.AgeAuthority,
      DemandExchangeEngine: dexMod.DemandExchangeEngine,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, Rng, AgeAuthority, DemandExchangeEngine } = await loadRuntime();
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new DemandExchangeEngine({
      clock,
      rng: new Rng(`corp-dex-${key}`),
      ageAuthority,
    });
    engine.registerMerchant(key, `Merchant ${key}`);
    slot = { engine, ageAuthority };
    slots.set(key, slot);
  }
  return slot;
}

export const driver: Driver = {
  async reset() {
    slots.clear();
    seq = 0;
  },

  async dispatch(key: string, event: Event) {
    const slot = await slotFor(key);
    const { engine, ageAuthority } = slot;

    switch (event.type) {
      case "admitStage1": {
        const merchant = engine.getMerchant(key);
        if (merchant.state.stage !== "OfferIdle") return "refused";
        const snap = ageAuthority.snapshot();
        const res = engine.admitStage1({
          offerId: `off_${++seq}`,
          merchantId: key,
          memberId: `mem_${seq}`,
          memberAge: event.memberAge,
          expectedUtility: event.expectedUtility,
          holdoutBucket: event.holdoutBucket,
          autoRouteHoldout: false,
        });
        if (!res.ok) {
          ageAuthority.restore(snap);
          return "refused";
        }
        slot.activeOfferId = res.offer.offerId;
        slot.activeMemberId = res.offer.memberId;
        return "accepted";
      }

      case "routeHoldoutOrganicOnly": {
        if (!slot.activeOfferId) return "refused";
        const res = engine.routeHoldoutOrganicOnly(key, slot.activeOfferId);
        if (!res.ok) return "refused";
        slot.activeOfferId = undefined;
        return "accepted";
      }

      case "deliverOffer": {
        if (!slot.activeOfferId) return "refused";
        const snap = ageAuthority.snapshot();
        const res = engine.deliverOffer({
          offerId: slot.activeOfferId,
          merchantId: key,
          // Stage 2 is bound to the recipient recorded on the offer at Stage 1.
          memberId: slot.activeMemberId,
          memberAge: event.memberAge,
          bidCents: event.bidCents,
          conciergeText: "Helpful adult venue recommendation.",
        });
        if (!res.ok) {
          ageAuthority.restore(snap);
          return "refused";
        }
        return "accepted";
      }

      case "recordOutcome": {
        if (!slot.activeOfferId) return "refused";
        const res = engine.recordOutcome({
          offerId: slot.activeOfferId,
          merchantId: key,
          satisfied: event.satisfied,
          disputed: event.disputed,
          simPct: event.simPct,
          actualPct: event.actualPct,
        });
        if (!res.ok) return "refused";
        slot.activeOfferId = undefined;
        return "accepted";
      }
    }
  },

  async observe(key: string): Promise<DemandExchangeState> {
    const slot = await slotFor(key);
    return slot.engine.getMerchant(key).state;
  },
};

export const options: Options = { keys: ["merchant-a", "merchant-b"], walks: 24, steps: 12 };
