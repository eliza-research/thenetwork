import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpSponsorship.conformance.ts";
import type { Event, SponsorshipDeal } from "../../gen/corpSponsorship.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

const INITIAL_DEAL: SponsorshipDeal = {
  phase: "SponsorDraft",
  cohortSize: 0,
  rankBoostBps: 0,
  piiFieldsShared: 0,
  hasMinorAttendees: false,
  venueTier: "VenueAllAges",
  category: "SponsorAllAgesSafe",
  coiVerified: false,
  coiActiveAtActivation: false,
  attendeeLeadShareOptInCount: 0,
  proofVerified: false,
  initialEscrowCents: 0,
  escrowCents: 0,
  settledCents: 0,
  directEventCogsCents: 0,
  counterOfferCount: 0,
};

interface EngineSlot {
  clock: any;
  engine: any;
  dealId?: string;
}

let runtimePromise: Promise<{ SimClock: any; SponsorshipEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpSponsorship driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/sponsorship.ts")).href),
    ]).then(([clockMod, spMod]) => ({
      SimClock: clockMod.SimClock,
      SponsorshipEngine: spMod.SponsorshipEngine,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, SponsorshipEngine } = await loadRuntime();
    const clock = new SimClock(START_MS);
    slot = { clock, engine: new SponsorshipEngine({ clock }) };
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
    const { engine } = slot;

    switch (event.type) {
      case "proposeSponsorship": {
        if (slot.dealId) return "refused";
        const cohortId = `coh_${++seq}`;
        const coh = engine.createCohortCard({
          cohortId,
          city: "nyc",
          category: event.category,
          venueTier: event.venueTier,
          cohortSize: event.cohortSize,
          hasMinorAttendees: event.hasMinorAttendees,
          allowMinorAllAgesVenue: event.hasMinorAttendees,
          summary: "Anonymous community meetup cohort",
          tags: ["community"],
        });
        if (!coh.ok) return "refused";
        const dealRes = engine.proposeDeal({
          dealId: `deal_${seq}`,
          cohortId: coh.cohort.cohortId,
          sponsorName: "BrandCo",
          eventName: "Community Gathering",
          escrowCents: event.escrowCents,
          rankBoostBps: event.rankBoostBps,
          piiFieldsShared: event.piiFieldsShared,
          pitchText: "Sponsoring anonymous community gathering.",
        });
        if (!dealRes.ok) return "refused";
        slot.dealId = dealRes.deal.dealId;
        return "accepted";
      }

      case "counterOfferSponsorship": {
        if (!slot.dealId) return "refused";
        const res = engine.recordNegotiationMessage(slot.dealId, {
          from: "sponsor",
          kind: "counter_offer",
          amountCents: event.counterAmountCents,
          text: "Revised sponsorship amount.",
        });
        return res.ok ? "accepted" : "refused";
      }

      case "activateSponsorship": {
        if (!slot.dealId) return "refused";
        const deltaMs = event.coiExpiresAtMs - event.nowMs;
        const res = engine.activateDeal(slot.dealId, {
          contractSigned: event.contractSigned,
          coiVerified: event.coiVerified,
          coiExpiresAtMs: slot.clock.now() + deltaMs,
          hostLiquorCovered: event.hostLiquorCovered,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "recordAttendeeLeadShareOptIn": {
        if (!slot.dealId) return "refused";
        const id = `att_${++seq}`;
        const res = engine.recordAttendeeLeadShare({
          dealId: slot.dealId,
          attendeeId: id,
          attendeeAge: event.attendeeIsMinor ? 16 : 28,
          workEmail: `${id}@company.example`,
          attendeeLeadShareOptIn: event.attendeeLeadShareOptIn,
        });
        return res.ok && res.optedIn ? "accepted" : "refused";
      }

      case "verifyFulfillment": {
        if (!slot.dealId) return "refused";
        const res = engine.verifyFulfillment(slot.dealId, {
          attendanceCount: event.attendanceConfirmed ? 30 : 0,
          mediaHashes: event.attendanceConfirmed ? ["sha256:verified-event-photo"] : [],
          disclosureConfirmed: event.disclosureConfirmed,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "settleSponsorship": {
        if (!slot.dealId) return "refused";
        const res = engine.settleDeal(slot.dealId);
        return res.ok ? "accepted" : "refused";
      }

      case "closeSponsorship": {
        if (!slot.dealId) return "refused";
        const res = engine.closeDeal(slot.dealId);
        return res.ok ? "accepted" : "refused";
      }
    }
  },

  async observe(key: string): Promise<SponsorshipDeal> {
    const slot = await slotFor(key);
    if (!slot.dealId) return { ...INITIAL_DEAL };
    return slot.engine.getDeal(slot.dealId).state;
  },
};

export const options: Options = { keys: ["deal-a", "deal-b"], walks: 24, steps: 10 };
