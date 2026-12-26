import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/channelTransport.conformance.ts";
import type {
  BrandFamily,
  ChannelTransportState,
  Event,
  TransportChannel,
} from "../../gen/channelTransport.ts";

const START_MS = Date.UTC(2026, 10, 5, 16, 0, 0);

const INITIAL_STATE: ChannelTransportState = {
  blooioEnabled: true,
  consentedChannels: [],
  globalStopped: false,
  brandFamily: "BrandNtwrk",
  senderBrand: "BrandNtwrk",
  leakChecked: false,
  leakPassed: false,
  deliveredCount: 0,
  deliveredChannel: "ChannelTwilioSms",
  outcome: "DeliveryPending",
};

interface TransportSlot {
  clock: any;
  consentStore: any;
  state: ChannelTransportState;
  phone: string;
  key: string;
}

let runtimePromise:
  | Promise<{
      SimClock: any;
      LeakGuard: any;
      MemoryTcpaConsentStore: any;
      MultiChannelTransportRouter: any;
      DEFAULT_BRAND_SENDER_POOLS: any;
      fromSpecBrandFamily: any;
      fromSpecChannel: any;
      toSpecBrandFamily: any;
      toSpecChannel: any;
    }>
  | undefined;

async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run channelTransport driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/core/src/guard.ts")).href),
      import(pathToFileURL(join(repo, "packages/network/src/transport/index.ts")).href),
    ]).then(([clockMod, guardMod, trMod]) => ({
      SimClock: clockMod.SimClock,
      LeakGuard: guardMod.LeakGuard,
      MemoryTcpaConsentStore: trMod.MemoryTcpaConsentStore,
      MultiChannelTransportRouter: trMod.MultiChannelTransportRouter,
      DEFAULT_BRAND_SENDER_POOLS: trMod.DEFAULT_BRAND_SENDER_POOLS,
      fromSpecBrandFamily: trMod.fromSpecBrandFamily,
      fromSpecChannel: trMod.fromSpecChannel,
      toSpecBrandFamily: trMod.toSpecBrandFamily,
      toSpecChannel: trMod.toSpecChannel,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, TransportSlot>();
let seq = 0;

async function slotFor(key: string): Promise<TransportSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, MemoryTcpaConsentStore } = await loadRuntime();
    const clock = new SimClock(START_MS);
    const id = ++seq;
    slot = {
      clock,
      consentStore: new MemoryTcpaConsentStore(clock),
      state: { ...INITIAL_STATE, consentedChannels: [] },
      phone: `+1212555${String(1000 + id).slice(-4)}`,
      key,
    };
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
    const rt = await loadRuntime();
    const s = slot.state;

    switch (event.type) {
      case "setMessageBrand": {
        if (s.outcome !== "DeliveryPending") return "refused";
        slot.state = { ...s, brandFamily: event.brand };
        return "accepted";
      }

      case "setBlooioEnabled": {
        if (s.blooioEnabled === event.isEnabled) return "refused";
        slot.state = { ...s, blooioEnabled: event.isEnabled };
        return "accepted";
      }

      case "grantChannelConsent": {
        if (s.outcome !== "DeliveryPending") return "refused";
        slot.clock.advance(1_000);
        const chId = rt.fromSpecChannel(event.ch);
        for (const b of ["ntwrk", "love", "career", "friendship"] as const) {
          await slot.consentStore.recordOptIn({
            personId: `p_${key}`,
            phone: slot.phone,
            channelType: chId,
            brandFamily: b,
            source: "conformance_driver",
            optInText: `Express consent for ${chId}`,
          });
        }
        const nextConsented = s.consentedChannels.includes(event.ch)
          ? s.consentedChannels
          : [...s.consentedChannels, event.ch];
        slot.state = { ...s, consentedChannels: nextConsented, globalStopped: false };
        return "accepted";
      }

      case "recordUniversalStop": {
        if (s.globalStopped) return "refused";
        slot.clock.advance(1_000);
        await slot.consentStore.recordUniversalStop({
          personId: `p_${key}`,
          phone: slot.phone,
          channelType: "twilio_sms",
          brandFamily: rt.fromSpecBrandFamily(s.brandFamily),
          source: "conformance_driver",
          revocationText: "STOP",
          revocationPhraseKind: "keyword:stop",
        });
        slot.state = {
          ...s,
          globalStopped: true,
          outcome: s.outcome === "DeliveryPending" ? "DeliverySuppressed" : s.outcome,
        };
        return "accepted";
      }

      case "passLeakGuard": {
        if (s.outcome !== "DeliveryPending" || s.leakChecked) return "refused";
        const guard = new rt.LeakGuard({ canaryShapes: true, contacts: true });
        if (guard.check("Clean coffee introduction on Thursday.").length > 0) return "refused";
        slot.state = { ...s, leakChecked: true, leakPassed: true };
        return "accepted";
      }

      case "failLeakGuard": {
        if (s.outcome !== "DeliveryPending" || s.leakChecked) return "refused";
        const guard = new rt.LeakGuard({ canaries: ["CANARY_DRIVER_1"], canaryShapes: true, contacts: true });
        if (guard.check("Leak CANARY_DRIVER_1").length === 0) return "refused";
        slot.state = { ...s, leakChecked: true, leakPassed: false, outcome: "DeliverySuppressed" };
        return "accepted";
      }

      case "deliverMessage": {
        if (
          s.outcome !== "DeliveryPending" ||
          s.deliveredCount !== 0 ||
          !s.leakChecked ||
          !s.leakPassed
        ) {
          return "refused";
        }
        const chId = rt.fromSpecChannel(event.ch);
        const brandId = rt.fromSpecBrandFamily(s.brandFamily);
        const senderBrandId = rt.fromSpecBrandFamily(event.senderBrand);
        const adapter = {
          channel: chId,
          provider: `driver_${chId}`,
          costChannelTag: chId,
          defaultUnitCostUsd: 0.005,
          isAvailable: () => (chId === "blooio" ? s.blooioEnabled : true),
          send: async () => ({ ok: true, providerMessageId: `drv_${key}_${chId}` }),
        };
        const router = new rt.MultiChannelTransportRouter({
          clock: slot.clock,
          consentStore: slot.consentStore,
          leakGuard: new rt.LeakGuard({ canaryShapes: true, contacts: true }),
          adapters: [adapter],
          env: { BLOOIO_DISABLED: s.blooioEnabled ? "0" : "1" },
        });
        const res = await router.send({
          idempotencyKey: `msg_${key}`,
          personId: `p_${key}`,
          brand: brandId,
          recipient: slot.phone,
          text: "Your approved coffee intro is confirmed for Thursday.",
          preferredChannel: chId,
          senderPoolOverride: rt.DEFAULT_BRAND_SENDER_POOLS[senderBrandId],
        });
        if (!res.ok || !res.deliveredChannel) return "refused";
        const deliveredSpecChannel: TransportChannel = rt.toSpecChannel(res.deliveredChannel);
        const deliveredSenderBrand: BrandFamily = rt.toSpecBrandFamily(
          res.senderPool?.brand ?? senderBrandId,
        );
        slot.state = {
          ...s,
          outcome: "DeliverySent",
          deliveredCount: s.deliveredCount + 1,
          deliveredChannel: deliveredSpecChannel,
          senderBrand: deliveredSenderBrand,
        };
        return "accepted";
      }
    }
  },

  async observe(key: string): Promise<ChannelTransportState> {
    const slot = await slotFor(key);
    return {
      ...slot.state,
      consentedChannels: [...slot.state.consentedChannels],
    };
  },
};

export const options: Options = { keys: ["msg-a", "msg-b"], walks: 24, steps: 10 };
