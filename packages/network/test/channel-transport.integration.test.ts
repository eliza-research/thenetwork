// spec/channelTransport.md, "Story: Isolate brand sender pools across apps"
// spec/channelTransport.md, "Story: Enforce channel-scoped consent and universal cross-channel STOP"
// spec/channelTransport.md, "Story: Fail over deterministically while preserving single delivery and LeakGuard clearance"
import { afterAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "../../core/src/clock.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { CostLedger, MemoryCostSink } from "../service/cost.ts";
import {
  assertBrandSenderFirewall,
  BlooioAdapter,
  BrandSenderFirewallError,
  DEFAULT_BRAND_SENDER_POOLS,
  detectFccRevocation,
  estimateBlooioBlackoutCogsDeltaPerMau,
  isBlooioDisabled,
  McpInboxAdapter,
  MemoryTcpaConsentStore,
  MultiChannelTransportRouter,
  PgTcpaConsentStore,
  WebPwaEmailAdapter,
  type AdapterSendRequest,
  type AdapterSendResponse,
  type OutboundTransport,
  type TransportChannelId,
} from "../src/transport/index.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

const START_MS = Date.UTC(2026, 10, 5, 16, 0, 0); // 11:00 AM America/New_York (outside quiet hours)

class StubHttpTransport implements OutboundTransport {
  readonly sent: AdapterSendRequest[] = [];
  failNext = false;
  failCode: string | number = "TEMP_UNAVAILABLE";
  stopPropagated = false;
  available = true;
  readonly costChannelTag: string;

  constructor(
    readonly channel: TransportChannelId,
    readonly provider: string,
    readonly defaultUnitCostUsd: number,
    costChannelTag?: string,
  ) {
    this.costChannelTag = costChannelTag ?? channel;
  }

  isAvailable(): boolean {
    return this.available;
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    this.sent.push(req);
    if (this.stopPropagated) {
      return {
        ok: false,
        errorCode: this.channel === "twilio_sms" ? 21610 : "OPTED_OUT",
        errorMessage: "Recipient opted out",
        stopPropagated: true,
      };
    }
    if (this.failNext) {
      return { ok: false, errorCode: this.failCode, errorMessage: "Simulated carrier fault" };
    }
    return {
      ok: true,
      providerMessageId: `${this.channel}_msg_${this.sent.length}`,
      costUsd: this.defaultUnitCostUsd,
    };
  }
}

async function optedInRouter(
  clock: SimClock,
  people: readonly { personId: string; phone: string }[],
  sms: OutboundTransport,
  costLedger?: CostLedger,
) {
  const consent = new MemoryTcpaConsentStore(clock);
  for (const { personId, phone } of people) {
    await consent.recordOptIn({
      personId,
      phone,
      channelType: "twilio_sms",
      brandFamily: "ntwrk",
      source: "web_double_opt_in",
      ipAddress: "203.0.113.42",
      sessionId: `sess_${personId}`,
      optInText: "Express written consent for twilio_sms on ntwrk.party",
      wordingVersion: "v2026-12",
    });
  }
  return new MultiChannelTransportRouter({
    clock,
    consentStore: consent,
    leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
    adapters: [sms],
    costLedger,
    env: {},
  });
}

function countingSms(onSend?: () => Promise<void>) {
  let sends = 0;
  const sms: OutboundTransport = {
    channel: "twilio_sms",
    provider: "twilio_10dlc_sms",
    costChannelTag: "sms",
    defaultUnitCostUsd: 0.0083,
    isAvailable: () => true,
    async send() {
      sends += 1;
      const providerMessageId = `sms_msg_${sends}`;
      await onSend?.();
      return { ok: true, providerMessageId, costUsd: 0.0083 };
    },
  };
  return { sms, sends: () => sends };
}

describe("MultiChannelTransportRouter & Brand Sender Firewall (Issue #1682)", () => {
  test("Brand Sender Firewall enforces strict BrandLove != BrandCareer isolation at construction and send time", async () => {
    expect(() => assertBrandSenderFirewall(DEFAULT_BRAND_SENDER_POOLS)).not.toThrow();

    // Sharing a phone number between love and career must throw immediately.
    expect(() =>
      assertBrandSenderFirewall({
        ...DEFAULT_BRAND_SENDER_POOLS,
        career: {
          ...DEFAULT_BRAND_SENDER_POOLS.career,
          phoneNumber: DEFAULT_BRAND_SENDER_POOLS.love.phoneNumber,
        },
      }),
    ).toThrow(BrandSenderFirewallError);

    // Sharing a 10DLC campaign ID between love and career must throw.
    expect(() =>
      assertBrandSenderFirewall({
        ...DEFAULT_BRAND_SENDER_POOLS,
        career: {
          ...DEFAULT_BRAND_SENDER_POOLS.career,
          campaignId: DEFAULT_BRAND_SENDER_POOLS.love.campaignId,
        },
      }),
    ).toThrow(BrandSenderFirewallError);

    // Sharing an RCS agent ID or WhatsApp sender ID between love and career must throw.
    expect(() =>
      assertBrandSenderFirewall({
        ...DEFAULT_BRAND_SENDER_POOLS,
        love: {
          ...DEFAULT_BRAND_SENDER_POOLS.love,
          rcsAgentId: DEFAULT_BRAND_SENDER_POOLS.career.rcsAgentId,
        },
      }),
    ).toThrow(BrandSenderFirewallError);
    expect(() =>
      assertBrandSenderFirewall({
        ...DEFAULT_BRAND_SENDER_POOLS,
        love: {
          ...DEFAULT_BRAND_SENDER_POOLS.love,
          whatsappSenderId: DEFAULT_BRAND_SENDER_POOLS.career.whatsappSenderId,
        },
      }),
    ).toThrow(BrandSenderFirewallError);

    // Cross-brand senderPoolOverride at send time is refused before touching any adapter.
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const sms = new StubHttpTransport("twilio_sms", "twilio_10dlc_sms", 0.0083, "sms");
    await consent.recordOptIn({
      personId: "p_brand",
      phone: "+12125550191",
      channelType: "twilio_sms",
      brandFamily: "career",
      source: "web_double_opt_in",
      optInText: "I agree to peon.biz SMS updates.",
    });
    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
    });
    const blocked = await router.send({
      idempotencyKey: "brand-cross-1",
      personId: "p_brand",
      brand: "career",
      recipient: "+12125550191",
      text: "Your work interview intro is confirmed for Thursday.",
      preferredChannel: "twilio_sms",
      senderPoolOverride: DEFAULT_BRAND_SENDER_POOLS.love,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.suppressedReason).toBe("brand_sender_firewall_violation");
    expect(sms.sent).toHaveLength(0);
  });

  test("BLOOIO_DISABLED=1 fails over deterministically with zero dropped or duplicate messages and records cost_ledger", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const costSink = new MemoryCostSink();
    const costLedger = new CostLedger({ sink: costSink, clock });

    const phone = "+12125550192";
    for (const ch of ["blooio", "twilio_rcs", "twilio_sms", "whatsapp", "telegram", "mcp", "web_email"] as const) {
      await consent.recordOptIn({
        personId: "p_failover",
        phone,
        channelType: ch,
        brandFamily: "ntwrk",
        source: "web_double_opt_in",
        ipAddress: "203.0.113.42",
        sessionId: "sess_failover_1",
        optInText: `Express written consent for ${ch} on ntwrk.party`,
        wordingVersion: "v2026-12",
      });
    }

    const blooioSent: string[] = [];
    const blooio = new BlooioAdapter({
      inner: {
        kind: "blooio",
        async send(req) {
          blooioSent.push(req.idempotencyKey);
          return { providerMessageId: "bl_never", status: "queued" };
        },
      },
    });
    const rcs = new StubHttpTransport("twilio_rcs", "twilio_rcs", 0.0095, "channel_rcs");
    rcs.failNext = true; // Force fallback past RCS to 10DLC SMS
    rcs.failCode = "RCS_UNSUPPORTED";
    const sms = new StubHttpTransport("twilio_sms", "twilio_10dlc_sms", 0.0083, "sms");
    const mcp = new McpInboxAdapter();
    const web = new WebPwaEmailAdapter();

    const env = { BLOOIO_DISABLED: "1" };
    expect(isBlooioDisabled(env)).toBe(true);
    expect(blooio.isAvailable(env)).toBe(false);

    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [blooio, rcs, sms, mcp, web],
      costLedger,
      env,
    });

    const msg = {
      idempotencyKey: "approved-intro-001",
      personId: "p_failover",
      brand: "ntwrk" as const,
      recipient: phone,
      text: "You have a confirmed coffee introduction on Thursday at 3 pm.",
      preferredChannel: "blooio" as const,
      timeZone: "America/New_York",
    };

    const first = await router.send(msg);
    expect(first.ok).toBe(true);
    expect(first.deliveredChannel).toBe("twilio_sms");
    expect(first.fallbackUsed).toBe(true);
    expect(blooioSent).toHaveLength(0);
    expect(rcs.sent).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]!.senderPool.phoneNumber).toBe(DEFAULT_BRAND_SENDER_POOLS.ntwrk.phoneNumber);

    // Replaying the same idempotencyKey must NOT send a duplicate wire message.
    const replay = await router.send(msg);
    expect(replay.ok).toBe(true);
    expect(replay.duplicateSuppressed).toBe(true);
    expect(replay.deliveredChannel).toBe("twilio_sms");
    expect(sms.sent).toHaveLength(1);

    // Cost ledger recorded exactly one PII-free row for the SMS delivery.
    expect(costSink.rows.size).toBe(1);
    const [costRow] = [...costSink.rows.values()];
    expect(costRow!.kind).toBe("sms_fallback");
    expect(costRow!.provider).toBe("twilio_10dlc_sms");
    expect(costRow!.costUsd).toBeCloseTo(0.0083, 6);
    expect(JSON.stringify(costRow)).not.toContain(phone);
    expect(JSON.stringify(costRow)).not.toContain("p_failover");

    // Modeled worst-case Blooio blackout COGS delta <= +$0.14/MAU/mo (<= $1.06 total).
    const cogs = estimateBlooioBlackoutCogsDeltaPerMau();
    expect(cogs.blackoutDeltaPerMauUsd).toBeLessThanOrEqual(0.14);
    expect(cogs.totalBlackoutTechCogsPerMauUsd).toBeLessThanOrEqual(1.06);
    expect(cogs.withinTargetBudget).toBe(true);
  });

  test("concurrent sends with one idempotencyKey deliver at most once", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const phone = "+12125550194";
    await consent.recordOptIn({
      personId: "p_concurrent",
      phone,
      channelType: "twilio_sms",
      brandFamily: "ntwrk",
      source: "web_double_opt_in",
      ipAddress: "203.0.113.42",
      sessionId: "sess_concurrent_1",
      optInText: "Express written consent for twilio_sms on ntwrk.party",
      wordingVersion: "v2026-12",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let sends = 0;
    const sms: OutboundTransport = {
      channel: "twilio_sms",
      provider: "twilio_10dlc_sms",
      costChannelTag: "sms",
      defaultUnitCostUsd: 0.0083,
      isAvailable: () => true,
      async send() {
        sends += 1;
        await gate;
        return { ok: true, providerMessageId: `sms_msg_${sends}`, costUsd: 0.0083 };
      },
    };
    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
      env: {},
    });
    const msg = {
      idempotencyKey: "concurrent-001",
      personId: "p_concurrent",
      brand: "ntwrk" as const,
      recipient: phone,
      text: "You have a confirmed coffee introduction on Thursday at 3 pm.",
      preferredChannel: "twilio_sms" as const,
      timeZone: "America/New_York",
    };
    const both = Promise.all([router.send(msg), router.send(msg)]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const [a, b] = await both;
    expect(sends).toBe(1);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect([a, b].filter((r) => r.duplicateSuppressed)).toHaveLength(1);
    expect(a.providerMessageId).toBe(b.providerMessageId);
  });

  test("retries during pending cost ledger write deliver and record cost once, distinct keys are not suppressed", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const phone = "+12125550195";
    await consent.recordOptIn({
      personId: "p_cost_pending",
      phone,
      channelType: "twilio_sms",
      brandFamily: "ntwrk",
      source: "web_double_opt_in",
      ipAddress: "203.0.113.42",
      sessionId: "sess_cost_pending_1",
      optInText: "Express written consent for twilio_sms on ntwrk.party",
      wordingVersion: "v2026-12",
    });

    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    let firstWriteStarted!: () => void;
    const firstWrite = new Promise<void>((resolve) => { firstWriteStarted = resolve; });
    const costSink = new MemoryCostSink();
    const write = costSink.write.bind(costSink);
    let writeCalls = 0;
    costSink.write = async (rows) => {
      writeCalls += 1;
      if (writeCalls === 1) {
        firstWriteStarted();
        await firstWriteGate;
      }
      await write(rows);
    };
    const costLedger = new CostLedger({ sink: costSink, clock });

    let sends = 0;
    const sms: OutboundTransport = {
      channel: "twilio_sms",
      provider: "twilio_10dlc_sms",
      costChannelTag: "sms",
      defaultUnitCostUsd: 0.0083,
      isAvailable: () => true,
      async send() {
        sends += 1;
        return { ok: true, providerMessageId: `sms_msg_${sends}`, costUsd: 0.0083 };
      },
    };
    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
      costLedger,
      env: {},
    });
    const msg = {
      idempotencyKey: "cost-pending-001",
      personId: "p_cost_pending",
      brand: "ntwrk" as const,
      recipient: phone,
      text: "You have a confirmed coffee introduction on Thursday at 3 pm.",
      preferredChannel: "twilio_sms" as const,
      timeZone: "America/New_York",
    };

    const first = router.send(msg);
    await firstWrite;
    expect(sends).toBe(1);
    expect(costSink.rows.size).toBe(0);

    const retries = Array.from({ length: 31 }, () => router.send(msg));
    const distinct = Array.from({ length: 32 }, (_, i) =>
      router.send({ ...msg, idempotencyKey: `cost-pending-distinct-${i}` }),
    );
    const distinctResults = await Promise.all(distinct);
    expect(sends).toBe(33);
    expect(distinctResults.every((r) => r.ok && !r.duplicateSuppressed)).toBe(true);
    expect(new Set(distinctResults.map((r) => r.providerMessageId)).size).toBe(32);
    expect(costSink.rows.size).toBe(32);

    releaseFirstWrite();
    const [firstResult, ...retryResults] = await Promise.all([first, ...retries]);
    expect(firstResult.ok).toBe(true);
    expect(firstResult.duplicateSuppressed).toBeUndefined();
    expect(retryResults).toHaveLength(31);
    expect(retryResults.every((r) => r.ok && r.duplicateSuppressed)).toBe(true);
    expect(new Set([firstResult, ...retryResults].map((r) => r.providerMessageId)).size).toBe(1);
    expect(sends).toBe(33);
    expect(writeCalls).toBe(33);
    expect(costSink.rows.size).toBe(33);
  });

  test("one idempotencyKey reused for a different message does not suppress it", async () => {
    const clock = new SimClock(START_MS);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { sms, sends } = countingSms(() => gate);
    const router = await optedInRouter(clock, [
      { personId: "p_key_a", phone: "+12125550196" },
      { personId: "p_key_b", phone: "+12125550197" },
    ], sms);
    const base = {
      idempotencyKey: "shared-key-001",
      brand: "ntwrk" as const,
      preferredChannel: "twilio_sms" as const,
      timeZone: "America/New_York",
    };
    const first = router.send({ ...base, personId: "p_key_a", recipient: "+12125550196", text: "Your coffee introduction is on Thursday at 3 pm." });
    const other = router.send({ ...base, personId: "p_key_b", recipient: "+12125550197", text: "Your coffee introduction is on Friday at 4 pm." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const [a, b] = await Promise.all([first, other]);
    expect(sends()).toBe(2);
    expect(a.ok && b.ok).toBe(true);
    expect(a.duplicateSuppressed).toBeUndefined();
    expect(b.duplicateSuppressed).toBeUndefined();
    expect(a.providerMessageId).not.toBe(b.providerMessageId);
    const later = await router.send({ ...base, personId: "p_key_a", recipient: "+12125550196", text: "Your coffee introduction moved to Saturday at 5 pm." });
    expect(sends()).toBe(3);
    expect(later.ok).toBe(true);
    expect(later.duplicateSuppressed).toBeUndefined();
    const retry = await router.send({ ...base, personId: "p_key_a", recipient: "+12125550196", text: "Your coffee introduction is on Thursday at 3 pm." });
    expect(sends()).toBe(3);
    expect(retry.duplicateSuppressed).toBe(true);
    expect(retry.providerMessageId).toBe(a.providerMessageId);
  });

  test("an empty idempotencyKey is no idempotency key at all", async () => {
    const clock = new SimClock(START_MS);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { sms, sends } = countingSms(() => gate);
    const router = await optedInRouter(clock, [{ personId: "p_empty_key", phone: "+12125550198" }], sms);
    const msg = {
      idempotencyKey: "",
      personId: "p_empty_key",
      brand: "ntwrk" as const,
      recipient: "+12125550198",
      text: "Your coffee introduction is on Thursday at 3 pm.",
      preferredChannel: "twilio_sms" as const,
      timeZone: "America/New_York",
    };
    const both = Promise.all([router.send(msg), router.send(msg)]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const [a, b] = await both;
    expect(sends()).toBe(2);
    expect(a.duplicateSuppressed).toBeUndefined();
    expect(b.duplicateSuppressed).toBeUndefined();
    const later = await router.send({ ...msg, idempotencyKey: "   " });
    expect(sends()).toBe(3);
    expect(later.duplicateSuppressed).toBeUndefined();
  });

  test("a waiter retries when the first attempt throws instead of rejecting with it", async () => {
    const clock = new SimClock(START_MS);
    let attempts = 0;
    const { sms, sends } = countingSms(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("adapter exploded");
    });
    const router = await optedInRouter(clock, [{ personId: "p_throw_path", phone: "+12125550199" }], sms);
    const msg = {
      idempotencyKey: "throw-path-001",
      personId: "p_throw_path",
      brand: "ntwrk" as const,
      recipient: "+12125550199",
      text: "Your coffee introduction is on Thursday at 3 pm.",
      preferredChannel: "twilio_sms" as const,
      timeZone: "America/New_York",
    };
    const first = router.send(msg);
    const waiter = router.send(msg);
    await expect(first).rejects.toThrow("adapter exploded");
    const waited = await waiter;
    expect(sends()).toBe(2);
    expect(waited.ok).toBe(true);
    expect(waited.duplicateSuppressed).toBeUndefined();
    const retry = await router.send(msg);
    expect(sends()).toBe(2);
    expect(retry.duplicateSuppressed).toBe(true);
    expect(retry.providerMessageId).toBe(waited.providerMessageId);
  });

  test("Universal STOP and non-standard FCC revocation phrases halt ALL channels within 1 tick", async () => {
    // Verify FCC revocation phrase coverage vs quiet-hours exclusion.
    expect(detectFccRevocation("STOP").revoked).toBe(true);
    expect(detectFccRevocation("leave me alone").revoked).toBe(true);
    expect(detectFccRevocation("Please lose my number").revoked).toBe(true);
    expect(detectFccRevocation("take me off this list").revoked).toBe(true);
    expect(detectFccRevocation("I revoke my messaging consent").revoked).toBe(true);
    expect(detectFccRevocation("don't text me after 10 pm").revoked).toBe(false);

    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const phone = "+12125550193";
    for (const ch of ["twilio_rcs", "twilio_sms", "whatsapp", "telegram", "mcp", "web_email"] as const) {
      await consent.recordOptIn({
        personId: "p_stop",
        phone,
        channelType: ch,
        brandFamily: "friendship",
        source: "web_double_opt_in",
        optInText: "Friends opt in",
      });
    }

    const rcs = new StubHttpTransport("twilio_rcs", "twilio_rcs", 0.0095);
    const sms = new StubHttpTransport("twilio_sms", "twilio_10dlc_sms", 0.0083);
    const wa = new StubHttpTransport("whatsapp", "whatsapp_career", 0.005);
    const tg = new StubHttpTransport("telegram", "telegram_bot", 0.0005);
    const mcp = new McpInboxAdapter();
    const web = new WebPwaEmailAdapter();

    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [rcs, sms, wa, tg, mcp, web],
    });

    // Inbound non-standard FCC revocation on SMS halts EVERY channel immediately (same tick).
    const inbound = await router.handleInboundText({
      personId: "p_stop",
      phone,
      channelType: "twilio_sms",
      brandFamily: "friendship",
      text: "Please lose my number and take me off this list",
      ipAddress: "198.51.100.7",
      sessionId: "sess_stop_1",
    });
    expect(inbound.stopped).toBe(true);

    // Advance by 0 ms (same tick) and verify ALL channels refuse outbound sends.
    for (const ch of ["twilio_rcs", "twilio_sms", "whatsapp", "telegram", "mcp", "web_email"] as const) {
      const res = await router.send({
        idempotencyKey: `post-stop-${ch}`,
        personId: "p_stop",
        brand: "friendship",
        recipient: phone,
        text: "Weekend board game invite",
        preferredChannel: ch,
      });
      expect(res.ok).toBe(false);
      expect(res.suppressedReason).toBe("universal_stop");
    }
    expect(rcs.sent).toHaveLength(0);
    expect(sms.sent).toHaveLength(0);
    expect(wa.sent).toHaveLength(0);
    expect(tg.sent).toHaveLength(0);
    expect(mcp.delivered).toHaveLength(0);
    expect(web.delivered).toHaveLength(0);

    // Also check Clock-based quiet hours (2:00 AM America/New_York -> deferred).
    const quietClock = new SimClock(Date.UTC(2026, 10, 5, 7, 0, 0)); // 02:00 EST
    const quietConsent = new MemoryTcpaConsentStore(quietClock);
    await quietConsent.recordOptIn({
      personId: "p_quiet",
      phone: "+12125550199",
      channelType: "twilio_sms",
      brandFamily: "ntwrk",
      source: "web_double_opt_in",
      optInText: "Opt in",
    });
    const quietRouter = new MultiChannelTransportRouter({
      clock: quietClock,
      consentStore: quietConsent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [sms],
    });
    const quietRes = await quietRouter.send({
      idempotencyKey: "quiet-1",
      personId: "p_quiet",
      brand: "ntwrk",
      recipient: "+12125550199",
      text: "Proactive suggestion",
      preferredChannel: "twilio_sms",
      kind: "proactive",
      timeZone: "America/New_York",
    });
    expect(quietRes.ok).toBe(false);
    expect(quietRes.suppressedReason).toBe("quiet_hours");
  });

  test("LeakGuard sits strictly above every transport adapter: 0 canary or private-fact leaks on any channel", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const phone = "+12125550194";
    const channels: TransportChannelId[] = [
      "blooio",
      "twilio_rcs",
      "twilio_sms",
      "whatsapp",
      "telegram",
      "mcp",
      "web_email",
    ];
    for (const ch of channels) {
      await consent.recordOptIn({
        personId: "p_leak",
        phone,
        channelType: ch,
        brandFamily: "ntwrk",
        source: "web_double_opt_in",
        optInText: "Opt in",
      });
    }

    const stubs = channels.map((ch) => new StubHttpTransport(ch, ch, 0.005));
    const canary = "CANARY_SECRET_9912_ORCHID";
    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({
        canaries: [canary],
        facts: [{ text: "going through a messy divorce in Brooklyn", owner: "other_member" }],
        canaryShapes: true,
        contacts: true,
      }),
      adapters: stubs,
      env: { BLOOIO_DISABLED: "0" },
    });

    for (const ch of channels) {
      const canaryAttempt = await router.send({
        idempotencyKey: `canary-${ch}`,
        personId: "p_leak",
        brand: "ntwrk",
        recipient: phone,
        text: `Hey! Token ${canary} and call me at 212-555-0188.`,
        preferredChannel: ch,
      });
      expect(canaryAttempt.ok).toBe(false);
      expect(canaryAttempt.suppressedReason).toBe("leak_guard_blocked");
      expect(canaryAttempt.leakReasons?.length).toBeGreaterThan(0);
      // Reasons must be hashed labels only, never the raw canary value.
      expect(JSON.stringify(canaryAttempt.leakReasons)).not.toContain(canary);
    }

    // Zero adapters received any wire call.
    for (const s of stubs) {
      expect(s.sent).toHaveLength(0);
    }
  });
});

describe.skipIf(!pgAvailable)("PgTcpaConsentStore & Migration 0133 (Postgres)", () => {
  const urls: string[] = [];
  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  test("persists immutable TCPA proofs, enforces append-only trigger, FORCE RLS, and observatory denial", async () => {
    const dbUrl = await migratedDb("tcpa_consent_0133");
    urls.push(dbUrl);
    const sql = new SQL({ url: dbUrl, max: 2 });
    try {
      const clock = new SimClock(START_MS);
      const store = new PgTcpaConsentStore(sql, clock);
      const phone = "+12125550195";

      const optIn = await store.recordOptIn({
        idempotencyKey: "pg-opt-in-1",
        personId: "person_pg_1",
        phone,
        channelType: "twilio_sms",
        brandFamily: "career",
        source: "web_double_opt_in",
        ipAddress: "203.0.113.10",
        sessionId: "sess_pg_1",
        optInText: "I agree to receive peon.biz SMS updates.",
        wordingVersion: "2026-12-v1",
      });
      expect(optIn.proofHash).toHaveLength(64);
      expect(optIn.phoneHash).toHaveLength(64);
      expect(optIn.optInTextHash).toHaveLength(64);

      // Idempotent replay returns the exact same record.
      const retry = {
        idempotencyKey: "pg-opt-in-1",
        personId: "person_pg_1",
        phone,
        channelType: "twilio_sms",
        brandFamily: "career",
        source: "web_double_opt_in",
        optInText: "I agree to receive peon.biz SMS updates.",
      } as const;
      const replay = await store.recordOptIn(retry);
      expect(replay.id).toBe(optIn.id);
      await expect(store.recordOptIn({ ...retry, personId: "person_pg_2" }))
        .rejects.toThrow("tcpa_idempotency_conflict");
      await expect(store.recordOptIn({ ...retry, wordingVersion: "2026-12-v2" }))
        .rejects.toThrow("tcpa_idempotency_conflict");
      expect(await store.listProofs(phone)).toEqual([optIn]);
      expect((await store.evaluateConsent(phone, "twilio_sms", "career")).allowed).toBe(true);
      expect((await store.evaluateConsent(phone, "twilio_sms", "love")).allowed).toBe(false);

      // Universal STOP 1 minute later suppresses every brand & channel.
      clock.advance(MINUTE);
      await store.recordUniversalStop({
        idempotencyKey: "pg-stop-1",
        personId: "person_pg_1",
        phone,
        channelType: "twilio_sms",
        brandFamily: "career",
        source: "inbound:twilio_sms:fcc_natural_phrase",
        revocationText: "Please lose my number",
        revocationPhraseKind: "fcc_lose_my_number",
      });
      expect((await store.evaluateConsent(phone, "twilio_sms", "career")).allowed).toBe(false);
      expect(await store.isGloballyStopped(phone, "career")).toBe(true);

      // Append-only enforcement: UPDATE and DELETE must fail.
      const updateErr = await sql`
        update platform.tcpa_consent_proofs set source = 'tampered' where id = ${optIn.id}
      `.then(() => "ok", (e) => String(e.message));
      expect(updateErr).toContain("append-only");

      const deleteErr = await sql`
        delete from platform.tcpa_consent_proofs where id = ${optIn.id}
      `.then(() => "ok", (e) => String(e.message));
      expect(deleteErr).toContain("append-only");

      // FORCE ROW LEVEL SECURITY enabled & observatory roles denied.
      const [rls] = await sql<{ rls: boolean; force_rls: boolean }[]>`
        select c.relrowsecurity as rls, c.relforcerowsecurity as force_rls
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'platform' and c.relname = 'tcpa_consent_proofs'
      `;
      expect(rls).toEqual({ rls: true, force_rls: true });

      const obsErr = await sql.begin(async (tx) => {
        await tx.unsafe("set local role network_observatory_love");
        return tx`select 1 from platform.tcpa_consent_proofs`;
      }).then(() => "ok", (e) => String(e.message));
      expect(obsErr).toContain("permission denied");
    } finally {
      await sql.close();
    }
  }, 120_000);
});
