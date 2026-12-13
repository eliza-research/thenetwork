import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { CostLedger, MemoryCostSink } from "../service/cost.ts";
import {
  assertBrandSenderFirewall,
  BlooioAdapter,
  BrandSenderFirewallError,
  DEFAULT_BRAND_SENDER_POOLS,
  McpInboxAdapter,
  MemoryTcpaConsentStore,
  MultiChannelTransportRouter,
  type AdapterSendRequest,
  type AdapterSendResponse,
  type BrandSenderPool,
  type OutboundTransport,
  type TransportChannelId,
} from "../src/transport/index.ts";

const START_MS = Date.UTC(2026, 10, 5, 16, 0, 0);
const QUIET_MS = Date.UTC(2026, 10, 5, 7, 0, 0);

class RecordingTransport implements OutboundTransport {
  readonly sent: AdapterSendRequest[] = [];
  readonly costChannelTag: string;
  private readonly behavior: (req: AdapterSendRequest) => Promise<AdapterSendResponse>;

  constructor(
    readonly channel: TransportChannelId,
    readonly provider: string,
    readonly defaultUnitCostUsd: number,
    behavior?: (req: AdapterSendRequest) => Promise<AdapterSendResponse>,
  ) {
    this.costChannelTag = channel === "twilio_sms" ? "sms" : channel;
    this.behavior =
      behavior ??
      ((req) =>
        Promise.resolve({
          ok: true,
          providerMessageId: `${this.channel}_${this.sent.length}_${req.message.idempotencyKey}`,
          costUsd: this.defaultUnitCostUsd,
        }));
  }

  isAvailable(): boolean {
    return true;
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    this.sent.push(req);
    return this.behavior(req);
  }
}

describe("MultiChannelTransportRouter firewall, idempotency, env, quiet-hours, and twin STOP hardening", () => {
  test("1. Brand Sender Firewall blocks cross-brand credential reuse via senderPoolOverride, formatted/whitespace duplicates, missing brand slots, and blank fields", async () => {
    expect(() =>
      assertBrandSenderFirewall({
        ...DEFAULT_BRAND_SENDER_POOLS,
        peon: {
          ...DEFAULT_BRAND_SENDER_POOLS.peon,
          phoneNumber: "+1 (212) 555-0102",
        },
      }),
    ).toThrow(BrandSenderFirewallError);

    expect(() =>
      assertBrandSenderFirewall({
        ...DEFAULT_BRAND_SENDER_POOLS,
        peon: {
          ...DEFAULT_BRAND_SENDER_POOLS.peon,
          campaignId: ` ${DEFAULT_BRAND_SENDER_POOLS.slop.campaignId.toUpperCase()} `,
        },
      }),
    ).toThrow(BrandSenderFirewallError);

    expect(() =>
      assertBrandSenderFirewall({
        ...DEFAULT_BRAND_SENDER_POOLS,
        slop: {
          ...DEFAULT_BRAND_SENDER_POOLS.slop,
          phoneNumber: "   ",
        },
      }),
    ).toThrow(BrandSenderFirewallError);

    const missingPeon = { ...DEFAULT_BRAND_SENDER_POOLS } as Record<string, BrandSenderPool>;
    delete missingPeon.peon;
    expect(() =>
      assertBrandSenderFirewall(missingPeon as Readonly<Record<"ntwrk" | "slop" | "peon" | "friends", BrandSenderPool>>),
    ).toThrow(BrandSenderFirewallError);

    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const sms = new RecordingTransport("twilio_sms", "twilio_10dlc_sms", 0.0083);
    await consent.recordOptIn({
      personId: "p_fw_override",
      phone: "+12125550171",
      channelType: "twilio_sms",
      brandFamily: "peon",
      source: "web_double_opt_in",
      optInText: "Express consent for peon.biz SMS.",
    });

    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
    });

    const stolenSlopCredsOnPeon = await router.send({
      idempotencyKey: "fw-override-slop-phone",
      personId: "p_fw_override",
      brand: "peon",
      recipient: "+12125550171",
      text: "Your technical interview schedule is ready.",
      preferredChannel: "twilio_sms",
      senderPoolOverride: {
        ...DEFAULT_BRAND_SENDER_POOLS.peon,
        phoneNumber: "+1 (212) 555-0102",
      },
    });
    expect(stolenSlopCredsOnPeon.ok).toBe(false);
    expect(stolenSlopCredsOnPeon.suppressedReason).toBe("brand_sender_firewall_violation");

    const stolenEmailOnPeon = await router.send({
      idempotencyKey: "fw-override-slop-email",
      personId: "p_fw_override",
      brand: "peon",
      recipient: "+12125550171",
      text: "Your technical interview schedule is ready.",
      preferredChannel: "twilio_sms",
      senderPoolOverride: {
        ...DEFAULT_BRAND_SENDER_POOLS.peon,
        emailFrom: "UPDATES@SLOP.DATE ",
      },
    });
    expect(stolenEmailOnPeon.ok).toBe(false);
    expect(stolenEmailOnPeon.suppressedReason).toBe("brand_sender_firewall_violation");
    expect(sms.sent).toHaveLength(0);

    const validDedicatedOverride = await router.send({
      idempotencyKey: "fw-override-dedicated-peon",
      personId: "p_fw_override",
      brand: "peon",
      recipient: "+12125550171",
      text: "Your technical interview schedule is ready.",
      preferredChannel: "twilio_sms",
      senderPoolOverride: {
        brand: "peon",
        phoneNumber: "+12125550188",
        campaignId: "cmp_10dlc_peon_dedicated_99",
        rcsAgentId: "rcs_agent_peon_dedicated_99",
        whatsappSenderId: "wa_sender_peon_dedicated_99",
        emailFrom: "hiring@peon.biz",
      },
    });
    expect(validDedicatedOverride.ok).toBe(true);
    expect(sms.sent).toHaveLength(1);
  });

  test("2. Single-delivery idempotency coalesces concurrent in-flight retries, rejects conflicting payload reuse, and refuses blank idempotencyKey", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const costSink = new MemoryCostSink();
    const costLedger = new CostLedger({ sink: costSink, clock });
    const phone = "+12125550172";
    const otherPhone = "+12125550173";

    await consent.recordOptIn({
      personId: "p_idem_1",
      phone,
      channelType: "twilio_sms",
      brandFamily: "ntwrk",
      source: "web_double_opt_in",
      optInText: "Opt in ntwrk",
    });
    await consent.recordOptIn({
      personId: "p_idem_2",
      phone: otherPhone,
      channelType: "twilio_sms",
      brandFamily: "peon",
      source: "web_double_opt_in",
      optInText: "Opt in peon",
    });

    let gateActive = false;
    let releaseAdapter!: () => void;
    const adapterGate = new Promise<void>((resolve) => {
      releaseAdapter = resolve;
    });
    const sms = new RecordingTransport("twilio_sms", "twilio_10dlc_sms", 0.0083, async (req) => {
      if (gateActive) {
        await adapterGate;
      }
      return {
        ok: true,
        providerMessageId: `sms_${req.message.idempotencyKey}`,
        costUsd: 0.0083,
      };
    });

    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
      costLedger,
    });

    const blankRes = await router.send({
      idempotencyKey: "   ",
      personId: "p_idem_1",
      brand: "ntwrk",
      recipient: phone,
      text: "Dinner intro confirmed.",
      preferredChannel: "twilio_sms",
    });
    expect(blankRes.ok).toBe(false);
    expect(blankRes.suppressedReason).toBe("invalid_idempotency_key");
    expect(sms.sent).toHaveLength(0);

    gateActive = true;

    const payload = {
      idempotencyKey: "concurrent-idem-001",
      personId: "p_idem_1",
      brand: "ntwrk" as const,
      recipient: phone,
      text: "Dinner intro confirmed for 7 pm.",
      preferredChannel: "twilio_sms" as const,
    };

    const p1 = router.send(payload);
    const p2 = router.send({ ...payload, recipient: "+1 (212) 555-0172" });
    const inFlightConflict = router.send({
      ...payload,
      brand: "peon",
      personId: "p_idem_2",
      recipient: otherPhone,
    });
    releaseAdapter();

    const [r1, r2, conflictWhileInFlight] = await Promise.all([p1, p2, inFlightConflict]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect([Boolean(r1.duplicateSuppressed), Boolean(r2.duplicateSuppressed)].sort()).toEqual([false, true]);
    expect(sms.sent).toHaveLength(1);
    expect(costSink.rows.size).toBe(1);

    expect(conflictWhileInFlight.ok).toBe(false);
    expect(conflictWhileInFlight.suppressedReason).toBe("idempotency_conflict");

    const postDeliveryConflict = await router.send({
      ...payload,
      text: "Different message body reusing key",
    });
    expect(postDeliveryConflict.ok).toBe(false);
    expect(postDeliveryConflict.suppressedReason).toBe("idempotency_conflict");
    expect(sms.sent).toHaveLength(1);
  });

  test("3. BlooioAdapter.send honors router/adapter env rather than process.env, and McpInboxAdapter allows compliance opt-out contact details while still blocking secrets", async () => {
    const prevGlobal = process.env.BLOOIO_DISABLED;
    process.env.BLOOIO_DISABLED = "1";
    try {
      const clock = new SimClock(START_MS);
      const consent = new MemoryTcpaConsentStore(clock);
      const phone = "+12125550174";
      await consent.recordOptIn({
        personId: "p_env_override",
        phone,
        channelType: "blooio",
        brandFamily: "ntwrk",
        source: "web_double_opt_in",
        optInText: "Opt in blooio",
      });

      const blooioCalls: string[] = [];
      const blooio = new BlooioAdapter({
        inner: {
          kind: "blooio",
          send(req) {
            blooioCalls.push(req.idempotencyKey);
            return Promise.resolve({ providerMessageId: `bl_${req.idempotencyKey}`, status: "queued" });
          },
        },
      });
      const routerEnabled = new MultiChannelTransportRouter({
        clock,
        consentStore: consent,
        leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
        adapters: [blooio],
        env: { BLOOIO_DISABLED: "0" },
      });

      const sentViaInjectedEnv = await routerEnabled.send({
        idempotencyKey: "env-blooio-enabled-1",
        personId: "p_env_override",
        brand: "ntwrk",
        recipient: phone,
        text: "Your table reservation is confirmed.",
        preferredChannel: "blooio",
      });
      expect(sentViaInjectedEnv.ok).toBe(true);
      expect(sentViaInjectedEnv.deliveredChannel).toBe("blooio");
      expect(blooioCalls).toEqual(["env-blooio-enabled-1"]);
    } finally {
      if (prevGlobal === undefined) {
        delete process.env.BLOOIO_DISABLED;
      } else {
        process.env.BLOOIO_DISABLED = prevGlobal;
      }
    }

    const disabledViaAdapterEnv = new BlooioAdapter({
      env: { BLOOIO_DISABLED: "1" },
      inner: {
        kind: "blooio",
        send() {
          return Promise.resolve({ providerMessageId: "bl_unexpected", status: "queued" });
        },
      },
    });
    const directBlocked = await disabledViaAdapterEnv.send({
      message: {
        idempotencyKey: "direct-disabled-1",
        personId: "p_direct",
        brand: "ntwrk",
        recipient: "+12125550174",
        text: "Hello",
      },
      senderPool: DEFAULT_BRAND_SENDER_POOLS.ntwrk,
      atMs: START_MS,
    });
    expect(directBlocked.ok).toBe(false);
    expect(directBlocked.errorCode).toBe("BLOOIO_DISABLED");

    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const mcp = new McpInboxAdapter();
    const complianceRouter = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [mcp],
    });

    const complianceOk = await complianceRouter.send({
      idempotencyKey: "mcp-compliance-confirm-1",
      personId: "p_mcp_comp",
      brand: "ntwrk",
      recipient: "+12125550175",
      kind: "compliance",
      preferredChannel: "mcp",
      text: "You are opted out of ntwrk alerts. Reply START or visit https://status.example.org/optout for carrier compliance details.",
    });
    expect(complianceOk.ok).toBe(true);
    expect(complianceOk.deliveredChannel).toBe("mcp");
    expect(mcp.delivered).toHaveLength(1);

    const rawEmailStillBlockedOnMcp = await complianceRouter.send({
      idempotencyKey: "mcp-compliance-email-fence-1",
      personId: "p_mcp_comp",
      brand: "ntwrk",
      recipient: "+12125550175",
      kind: "compliance",
      preferredChannel: "mcp",
      text: "Opt-out contact updates@ntwrk.party",
    });
    expect(rawEmailStillBlockedOnMcp.ok).toBe(false);

    const secretComplianceBlocked = await complianceRouter.send({
      idempotencyKey: "mcp-compliance-secret-1",
      personId: "p_mcp_comp",
      brand: "ntwrk",
      recipient: "+12125550175",
      kind: "compliance",
      preferredChannel: "mcp",
      text: "Opt-out token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890",
    });
    expect(secretComplianceBlocked.ok).toBe(false);
  });

  test("4. Empty or whitespace timeZone fails closed instead of bypassing quiet hours, and invalid QuietWindow bounds are rejected", async () => {
    const quietClock = new SimClock(QUIET_MS);
    const consent = new MemoryTcpaConsentStore(quietClock);
    const sms = new RecordingTransport("twilio_sms", "twilio_10dlc_sms", 0.0083);
    const phone = "+12125550176";
    await consent.recordOptIn({
      personId: "p_tz_empty",
      phone,
      channelType: "twilio_sms",
      brandFamily: "ntwrk",
      source: "web_double_opt_in",
      optInText: "Opt in",
    });

    expect(
      () =>
        new MultiChannelTransportRouter({
          clock: quietClock,
          consentStore: consent,
          leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
          adapters: [sms],
          quietWindow: { startHour: -1, endHour: 9 },
        }),
    ).toThrow(/quietWindow/i);

    const router = new MultiChannelTransportRouter({
      clock: quietClock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
    });

    const emptyTzRes = await router.send({
      idempotencyKey: "tz-empty-1",
      personId: "p_tz_empty",
      brand: "ntwrk",
      recipient: phone,
      text: "2 AM proactive ping",
      kind: "proactive",
      timeZone: "",
      preferredChannel: "twilio_sms",
    });
    expect(emptyTzRes.ok).toBe(false);
    expect(emptyTzRes.suppressedReason).toBe("invalid_timezone");
    expect(sms.sent).toHaveLength(0);
  });

  test("5. Carrier stopPropagated (21610 / OPTED_OUT) propagates opt-out to channelsTwinBaseUrl with redirect:error and timeout", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const phone = "+12125550177";
    await consent.recordOptIn({
      personId: "p_carrier_stop",
      phone,
      channelType: "twilio_sms",
      brandFamily: "peon",
      source: "web_double_opt_in",
      optInText: "Opt in peon SMS",
    });

    const sms = new RecordingTransport("twilio_sms", "twilio_10dlc_sms", 0.0083, () =>
      Promise.resolve({
        ok: false,
        errorCode: 21610,
        errorMessage: "Attempt to send to unsubscribed recipient",
        stopPropagated: true,
      }),
    );

    const twinCalls: Array<{ url: string; redirect?: RequestRedirect; hasSignal: boolean; body: string }> = [];
    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
      channelsTwinBaseUrl: "http://127.0.0.1:19482/",
      fetchImpl: (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        twinCalls.push({
          url,
          redirect: init?.redirect,
          hasSignal: Boolean(init?.signal),
          body: typeof init?.body === "string" ? init.body : "",
        });
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      },
    });

    const res = await router.send({
      idempotencyKey: "carrier-21610-1",
      personId: "p_carrier_stop",
      brand: "peon",
      recipient: phone,
      text: "Interview reminder",
      preferredChannel: "twilio_sms",
    });
    expect(res.ok).toBe(false);
    expect(res.suppressedReason).toBe("universal_stop");
    expect(await consent.isGloballyStopped(phone, "peon")).toBe(true);
    expect(twinCalls).toHaveLength(1);
    expect(twinCalls[0]?.url).toBe("http://127.0.0.1:19482/mock/corp/channels/opt-out");
    expect(twinCalls[0]?.redirect).toBe("error");
    expect(twinCalls[0]?.hasSignal).toBe(true);
    expect(JSON.parse(twinCalls[0]?.body ?? "{}")).toEqual({ to: phone, action: "stop" });
  });
});
