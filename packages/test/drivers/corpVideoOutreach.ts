import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpVideoOutreach.conformance.ts";
import type { Event, VideoCallSession } from "../../gen/corpVideoOutreach.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

const INITIAL_CALL: VideoCallSession = {
  phase: "CallIdle",
  kind: "OutreachSalesB2B",
  relationship: "PreExistingWarm",
  accreditedVerified: false,
  recipientAdult: false,
  b2bOrOptIn: false,
  aiDisclosed: false,
  c2paProvenanceAttached: false,
  twoPartyRecordingConsent: false,
  recordingBufferActive: false,
  spentCents: 0,
};

interface EngineSlot {
  engine: any;
  callId?: string;
}

let runtimePromise: Promise<{ SimClock: any; VideoOutreachEngine: any; DEFAULT_AI_DISCLOSURE_TEXT: string }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpVideoOutreach driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/video-outreach.ts")).href),
    ]).then(([clockMod, vidMod]) => ({
      SimClock: clockMod.SimClock,
      VideoOutreachEngine: vidMod.VideoOutreachEngine,
      DEFAULT_AI_DISCLOSURE_TEXT: vidMod.DEFAULT_AI_DISCLOSURE_TEXT,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, VideoOutreachEngine } = await loadRuntime();
    slot = { engine: new VideoOutreachEngine({ clock: new SimClock(START_MS) }) };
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
    const { DEFAULT_AI_DISCLOSURE_TEXT } = await loadRuntime();

    switch (event.type) {
      case "scheduleCall": {
        if (slot.callId) return "refused";
        const id = ++seq;
        const res = engine.scheduleCall({
          callId: `call_${id}`,
          counterpartyName: `Partner ${id}`,
          counterpartyId: `cp_${id}`,
          kind: event.kind,
          relationship: event.relationship,
          accreditedVerified: event.accreditedVerified,
          recipientAge: event.recipientAge,
          isB2BContact: event.isB2BContact,
          hasExplicitOptIn: event.hasExplicitOptIn,
          onSuppressionList: event.onSuppressionList,
        });
        if (!res.ok) return "refused";
        slot.callId = res.call.callId;
        return "accepted";
      }

      case "deliverAiDisclosure": {
        if (!slot.callId) return "refused";
        const res = engine.deliverDisclosure(
          slot.callId,
          event.disclosureNoticeValid ? DEFAULT_AI_DISCLOSURE_TEXT : "hi",
          { disableC2pa: !event.c2paProvenanceValid },
        );
        return res.ok ? "accepted" : "refused";
      }

      case "connectCall": {
        if (!slot.callId) return "refused";
        const res = engine.connectCall(slot.callId, event.initialCostCents);
        return res.ok ? "accepted" : "refused";
      }

      case "startRecording": {
        if (!slot.callId) return "refused";
        const res = engine.startRecording(slot.callId, {
          hostConsented: event.hostConsented,
          recipientConsented: event.recipientConsented,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "meterCallCost": {
        if (!slot.callId) return "refused";
        const res = engine.meterCost(slot.callId, event.deltaCents);
        return res.ok ? "accepted" : "refused";
      }

      case "endCall": {
        if (!slot.callId) return "refused";
        const res = engine.endCall(slot.callId);
        return res.ok ? "accepted" : "refused";
      }

      case "haltCallOnOptOut": {
        if (!slot.callId) return "refused";
        const res = engine.haltOnOptOut(slot.callId);
        return res.ok ? "accepted" : "refused";
      }
    }
  },

  async observe(key: string): Promise<VideoCallSession> {
    const slot = await slotFor(key);
    if (!slot.callId) return { ...INITIAL_CALL };
    return slot.engine.getCall(slot.callId).state;
  },
};

export const options: Options = { keys: ["call-a", "call-b"], walks: 24, steps: 10 };
