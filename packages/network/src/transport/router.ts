import type { Clock } from "../../../core/src/clock.ts";
import { LeakGuard } from "../../../core/src/guard.ts";
import {
  brandSenderFirewallOk,
  channelExpressConsentAllows,
  selectFailoverChannel,
  senderPoolsIsolated,
  type TransportChannel,
} from "@thenetwork/core/rules/channelTransport";
import { withinQuietHours } from "@thenetwork/core/rules/quietHours";
import type { CostKind, CostLedger } from "../../service/cost.ts";
import { isBlooioDisabled } from "./adapters.ts";

export interface QuietWindow {
  readonly startHour: number;
  readonly endHour: number;
}

const DEFAULT_QUIET_WINDOW: QuietWindow = { startHour: 21, endHour: 9 };

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isQuietAt(atMs: number, timeZone: string, window: QuietWindow = DEFAULT_QUIET_WINDOW): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(atMs));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const localHour = hour + minute / 60;
  return withinQuietHours(localHour, window.startHour, window.endHour);
}
import {
  detectFccRevocation,
  hashConsentField,
  hashPhoneIdentifier,
  type TcpaConsentStore,
} from "./tcpa-consent.ts";
import {
  fromSpecChannel,
  toSpecBrandFamily,
  toSpecChannel,
  toSpecSenderPool,
  type BrandAppId,
  type BrandSenderPool,
  type OutboundTransport,
  type TransportAttempt,
  type TransportChannelId,
  type TransportMessage,
  type TransportSendResult,
} from "./types.ts";

/**
 * Default brand-isolated sender pools.
 * Formal invariant (`spec/channelTransport.md`): `BrandLove != BrandCareer` — love (`slop.date`)
 * and enterprise work (`peon.biz` / `ntwrk.work`) never share phone numbers, 10DLC campaign IDs,
 * RCS agent IDs, WhatsApp senders, or email sender addresses.
 */
export const DEFAULT_BRAND_SENDER_POOLS: Readonly<Record<BrandAppId, BrandSenderPool>> = {
  ntwrk: {
    brand: "ntwrk",
    phoneNumber: "+12125550101",
    campaignId: "cmp_10dlc_ntwrk_01",
    rcsAgentId: "rcs_agent_ntwrk_01",
    whatsappSenderId: "wa_sender_ntwrk_01",
    emailFrom: "updates@ntwrk.party",
  },
  love: {
    brand: "love",
    phoneNumber: "+12125550102",
    campaignId: "cmp_10dlc_love_02",
    rcsAgentId: "rcs_agent_love_02",
    whatsappSenderId: "wa_sender_love_02",
    emailFrom: "updates@slop.date",
  },
  career: {
    brand: "career",
    phoneNumber: "+12125550103",
    campaignId: "cmp_10dlc_career_03",
    rcsAgentId: "rcs_agent_career_03",
    whatsappSenderId: "wa_sender_career_03",
    emailFrom: "updates@peon.biz",
  },
  friendship: {
    brand: "friendship",
    phoneNumber: "+12125550104",
    campaignId: "cmp_10dlc_friendship_04",
    rcsAgentId: "rcs_agent_friendship_04",
    whatsappSenderId: "wa_sender_friendship_04",
    emailFrom: "updates@friends.help",
  },
};

export class BrandSenderFirewallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrandSenderFirewallError";
  }
}

/**
 * Verifies the Brand Sender Firewall across all configured sender pools.
 * Throws `BrandSenderFirewallError` if any two distinct brand families reuse a phone number,
 * 10DLC campaign ID, RCS agent ID, WhatsApp Career sender ID, or email sender address.
 */
export function assertBrandSenderFirewall(
  pools: Readonly<Record<BrandAppId, BrandSenderPool>>,
): void {
  const entries = Object.entries(pools) as [BrandAppId, BrandSenderPool][];
  for (const [key, pool] of entries) {
    if (!brandSenderFirewallOk(toSpecBrandFamily(key), toSpecBrandFamily(pool.brand))) {
      throw new BrandSenderFirewallError(
        `Brand sender firewall violation: slot '${key}' mapped to pool brand '${pool.brand}'.`,
      );
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const [, a] = entries[i]!;
    for (let j = i + 1; j < entries.length; j++) {
      const [, b] = entries[j]!;
      // spec/channelTransport.md, "Each brand family uses only its own sender pool"
      if (
        !senderPoolsIsolated(toSpecSenderPool(a), toSpecSenderPool(b)) ||
        a.emailFrom.trim().toLowerCase() === b.emailFrom.trim().toLowerCase()
      ) {
        throw new BrandSenderFirewallError(
          `Brand sender firewall violation: '${a.brand}' and '${b.brand}' share sender credentials.`,
        );
      }
    }
  }
}

export interface MultiChannelRouterOptions {
  readonly clock: Clock;
  readonly consentStore: TcpaConsentStore;
  readonly leakGuard: LeakGuard;
  readonly adapters: readonly OutboundTransport[];
  readonly senderPools?: Readonly<Record<BrandAppId, BrandSenderPool>>;
  readonly costLedger?: CostLedger;
  readonly env?: Record<string, string | undefined>;
  readonly quietWindow?: QuietWindow;
  /** Optional twin base URL to propagate STOP webhooks/state immediately. */
  readonly channelsTwinBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function idempotencyScope(msg: TransportMessage): string | null {
  if (!msg.idempotencyKey.trim()) {
    return null;
  }
  return JSON.stringify([
    msg.idempotencyKey,
    msg.personId,
    msg.brand,
    msg.recipient,
    msg.text,
  ]);
}

function ledgerKindForChannel(channel: TransportChannelId): CostKind {
  return channel === "twilio_sms" ? "sms_fallback" : "other";
}

/**
 * Unified multi-channel outbound transport router.
 *
 * Security & Compliance invariants:
 * - `LeakGuard` sits strictly ABOVE every transport adapter (zero bypass).
 * - Brand Sender Firewall (`BrandLove != BrandCareer`) is validated at construction and pre-send.
 * - Channel-scoped TCPA consent + universal cross-channel STOP are enforced via generated Quint rules.
 * - Quiet hours use `Clock` only (never `Date.now()`).
 * - Single-delivery idempotency guarantees zero duplicate deliveries across failovers and retries.
 * - `BLOOIO_DISABLED=1` deterministically fails over to 10DLC SMS/RCS, WhatsApp, Telegram, MCP, or Web/Email.
 */
export class MultiChannelTransportRouter {
  private readonly adapters = new Map<TransportChannelId, OutboundTransport>();
  private readonly senderPools: Readonly<Record<BrandAppId, BrandSenderPool>>;
  private readonly deliveredReceipts = new Map<string, TransportSendResult>();
  private readonly inFlight = new Map<string, Promise<TransportSendResult>>();
  private readonly opts: MultiChannelRouterOptions;

  constructor(opts: MultiChannelRouterOptions) {
    this.opts = opts;
    this.senderPools = opts.senderPools ?? DEFAULT_BRAND_SENDER_POOLS;
    assertBrandSenderFirewall(this.senderPools);
    for (const adapter of opts.adapters) {
      this.adapters.set(adapter.channel, adapter);
    }
  }

  getSenderPool(brand: BrandAppId): BrandSenderPool {
    return this.senderPools[brand];
  }

  /**
   * Process an inbound text on any channel: if an exact STOP keyword or non-standard FCC
   * consent-revocation phrase is detected, record `universal_stop` immediately so outbound
   * sends across ALL channels halt within the same tick.
   */
  async handleInboundText(input: {
    readonly personId?: string;
    readonly phone: string;
    readonly channelType: TransportChannelId;
    readonly brandFamily: BrandAppId;
    readonly text: string;
    readonly ipAddress?: string;
    readonly sessionId?: string;
    readonly idempotencyKey?: string;
  }): Promise<{ stopped: boolean; reason: string }> {
    const match = detectFccRevocation(input.text);
    if (!match.revoked) {
      return { stopped: false, reason: match.reason };
    }
    const idempotencyKey = input.idempotencyKey?.trim()
      ? hashConsentField(JSON.stringify([
          "inbound-stop-v1", input.idempotencyKey, hashPhoneIdentifier(input.phone),
          input.brandFamily, input.channelType, input.personId ? input.personId.trim() : null,
          input.text.trim(), match.kind, match.reason,
        ]))
      : undefined;
    const proof = await this.opts.consentStore.recordUniversalStop({
      idempotencyKey,
      personId: input.personId,
      phone: input.phone,
      channelType: input.channelType,
      brandFamily: input.brandFamily,
      source: `inbound:${input.channelType}:${match.kind}`,
      ipAddress: input.ipAddress,
      sessionId: input.sessionId,
      revocationText: input.text,
      revocationPhraseKind: match.reason,
    });
    if (this.opts.channelsTwinBaseUrl) {
      const records = await this.opts.consentStore.listProofs(input.phone);
      if (records.some(row => channelExpressConsentAllows(row.action === "opt_in", true, row.recordedAtMs, proof.recordedAtMs))) {
        return { stopped: true, reason: match.reason };
      }
      const fetchFn = this.opts.fetchImpl ?? fetch;
      const base = this.opts.channelsTwinBaseUrl.replace(/\/+$/, "");
      await fetchFn(`${base}/mock/channels/opt-out`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": proof.id },
        body: JSON.stringify({ to: input.phone, action: "stop" }),
      }).catch(() => {});
    }
    return { stopped: true, reason: match.reason };
  }

  async send(msg: TransportMessage): Promise<TransportSendResult> {
    const scope = idempotencyScope(msg);
    if (scope === null) {
      return this.sendOnce(msg, null);
    }
    const pending = this.inFlight.get(scope);
    if (pending) {
      let first: TransportSendResult;
      try {
        first = await pending;
      } catch {
        return this.send(msg);
      }
      if (first.ok) {
        return { ...first, duplicateSuppressed: true };
      }
      return this.send(msg);
    }
    const attempt = this.sendOnce(msg, scope);
    this.inFlight.set(scope, attempt);
    try {
      return await attempt;
    } finally {
      if (this.inFlight.get(scope) === attempt) {
        this.inFlight.delete(scope);
      }
    }
  }

  private async sendOnce(msg: TransportMessage, scope: string | null): Promise<TransportSendResult> {
    const atMs = this.opts.clock.now();

    // 1. Single-delivery idempotency: never duplicate an already-delivered approved message.
    const existing = scope === null ? undefined : this.deliveredReceipts.get(scope);
    if (existing) {
      return { ...existing, duplicateSuppressed: true };
    }

    // 2. Mandatory LeakGuard ABOVE the transport router: no adapter can emit unguarded text.
    const leakReasons = this.opts.leakGuard.check(msg.text, {
      exceptOwner: msg.leakContext?.exceptOwner,
      contacts: msg.leakContext?.contacts ?? msg.kind !== "compliance",
      contactAllow: msg.leakContext?.contactAllow,
    });
    if (leakReasons.length > 0) {
      return {
        ok: false,
        idempotencyKey: msg.idempotencyKey,
        brand: msg.brand,
        fallbackUsed: false,
        suppressedReason: "leak_guard_blocked",
        leakReasons,
        attempts: [],
        atMs,
      };
    }

    // 3. Brand Sender Firewall: verify message brand matches sender pool brand.
    const senderPool = msg.senderPoolOverride ?? this.senderPools[msg.brand];
    if (
      !senderPool ||
      !brandSenderFirewallOk(toSpecBrandFamily(msg.brand), toSpecBrandFamily(senderPool.brand))
    ) {
      return {
        ok: false,
        idempotencyKey: msg.idempotencyKey,
        brand: msg.brand,
        fallbackUsed: false,
        suppressedReason: "brand_sender_firewall_violation",
        attempts: [],
        atMs,
      };
    }

    // 4. Clock-based quiet hours for agent-initiated non-compliance, non-safety messages.
    const kind = msg.kind ?? "transactional";
    if (kind !== "reply" && kind !== "compliance" && kind !== "safety" && msg.timeZone) {
      if (!isValidTimeZone(msg.timeZone)) {
        return {
          ok: false,
          idempotencyKey: msg.idempotencyKey,
          brand: msg.brand,
          fallbackUsed: false,
          suppressedReason: "invalid_timezone",
          attempts: [],
          atMs,
        };
      }
      if (isQuietAt(atMs, msg.timeZone, this.opts.quietWindow)) {
        return {
          ok: false,
          idempotencyKey: msg.idempotencyKey,
          brand: msg.brand,
          fallbackUsed: false,
          suppressedReason: "quiet_hours",
          attempts: [],
          atMs,
        };
      }
    }

    // 5. Channel-scoped TCPA express consent & universal cross-channel STOP suppression.
    if (kind !== "compliance") {
      const stopped = await this.opts.consentStore.isGloballyStopped(msg.recipient, msg.brand);
      if (stopped) {
        return {
          ok: false,
          idempotencyKey: msg.idempotencyKey,
          brand: msg.brand,
          fallbackUsed: false,
          suppressedReason: "universal_stop",
          attempts: [],
          atMs,
        };
      }
    }

    const consentedChannels =
      kind === "compliance"
        ? new Set<TransportChannelId>(this.adapters.keys())
        : await this.opts.consentStore.consentedChannelsFor(msg.recipient, msg.brand);
    if (consentedChannels.size === 0) {
      return {
        ok: false,
        idempotencyKey: msg.idempotencyKey,
        brand: msg.brand,
        fallbackUsed: false,
        suppressedReason: "no_express_consent",
        attempts: [],
        atMs,
      };
    }

    // 6. Deterministic failover order using generated `selectFailoverChannel`.
    const env = this.opts.env ?? process.env;
    const blooioAdapter = this.adapters.get("blooio");
    const blooioEnabled = !isBlooioDisabled(env) && Boolean(blooioAdapter?.isAvailable(env));
    const preferred: TransportChannelId = msg.preferredChannel ?? "blooio";

    const consentedSpec: TransportChannel[] = [...consentedChannels].map(toSpecChannel);
    const healthyChannels = new Set<TransportChannelId>();
    for (const [ch, adapter] of this.adapters) {
      if (adapter.isAvailable(env)) {
        healthyChannels.add(ch);
      }
    }

    const attempts: TransportAttempt[] = [];
    while (healthyChannels.size > 0) {
      const healthySpec: TransportChannel[] = [...healthyChannels].map(toSpecChannel);
      // spec/channelTransport.md, "Deterministic failover skips disabled Blooio and selects the first healthy consented channel"
      const selected = selectFailoverChannel(
        toSpecChannel(preferred),
        blooioEnabled,
        consentedSpec,
        healthySpec,
      );
      if (selected.tag === "NoUsableChannel") {
        break;
      }
      const candidate = fromSpecChannel(selected.channel);
      const adapter = this.adapters.get(candidate);
      if (!adapter) {
        healthyChannels.delete(candidate);
        continue;
      }

      const res = await adapter.send({ message: msg, senderPool, atMs });
      attempts.push({
        channel: candidate,
        ok: res.ok,
        ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
        ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
      });

      if (res.ok) {
        const costUsd = res.costUsd ?? adapter.defaultUnitCostUsd;
        const fallbackUsed = candidate !== preferred;
        if (this.opts.costLedger) {
          await this.opts.costLedger.record({
            app: msg.brand,
            kind: ledgerKindForChannel(candidate),
            provider: adapter.provider,
            costUsd,
            unitCostUsd: costUsd,
            quantity: 1,
            estimated: true,
            detail: {
              channel: adapter.costChannelTag,
              fallbackUsed,
              brand: msg.brand,
            },
          });
        }
        const receipt: TransportSendResult = {
          ok: true,
          idempotencyKey: msg.idempotencyKey,
          brand: msg.brand,
          deliveredChannel: candidate,
          providerMessageId: res.providerMessageId,
          senderPool,
          fallbackUsed,
          attempts,
          costUsd,
          atMs,
        };
        if (scope !== null) {
          this.deliveredReceipts.set(scope, receipt);
        }
        return receipt;
      }

      if (res.stopPropagated) {
        await this.opts.consentStore.recordUniversalStop({
          personId: msg.personId,
          phone: msg.recipient,
          channelType: candidate,
          brandFamily: msg.brand,
          source: `carrier_stop:${adapter.provider}`,
          revocationText: `carrier_error_${String(res.errorCode ?? "OPTED_OUT")}`,
          revocationPhraseKind: `carrier_${String(res.errorCode ?? "OPTED_OUT")}`,
          atMs,
        });
        return {
          ok: false,
          idempotencyKey: msg.idempotencyKey,
          brand: msg.brand,
          fallbackUsed: candidate !== preferred,
          suppressedReason: "universal_stop",
          attempts,
          atMs,
        };
      }

      healthyChannels.delete(candidate);
    }

    return {
      ok: false,
      idempotencyKey: msg.idempotencyKey,
      brand: msg.brand,
      fallbackUsed: attempts.some((a) => a.channel !== preferred),
      suppressedReason: "all_channels_failed",
      attempts,
      atMs,
    };
  }
}

/**
 * Modeled worst-case monthly Tech COGS delta per MAU when `BLOOIO_DISABLED=1` forces
 * failover to 10DLC SMS/RCS + Web/MCP (Issue #1682 AC: worst-case delta <= +$0.14/MAU/mo,
 * total Tech COGS <= $1.06/MAU/mo).
 */
export function estimateBlooioBlackoutCogsDeltaPerMau(opts: {
  readonly baseTechCogsPerMauUsd?: number;
  readonly monthlyMessagesPerMau?: number;
  readonly blooioUnitUsd?: number;
  readonly smsRcsBlendUnitUsd?: number;
  readonly mcpWebOffloadShare?: number;
} = {}): {
  readonly baselineTechCogsPerMauUsd: number;
  readonly blackoutDeltaPerMauUsd: number;
  readonly totalBlackoutTechCogsPerMauUsd: number;
  readonly withinTargetBudget: boolean;
} {
  const baseline = opts.baseTechCogsPerMauUsd ?? 0.92;
  const msgs = Math.max(0, opts.monthlyMessagesPerMau ?? 20);
  const blooioUnit = opts.blooioUnitUsd ?? 0.0025;
  const smsRcsUnit = opts.smsRcsBlendUnitUsd ?? 0.0089;
  const offloadShare = Math.min(1, Math.max(0, opts.mcpWebOffloadShare ?? 0.25));
  const carrierShare = 1 - offloadShare;
  const blooioMonthly = msgs * blooioUnit;
  const blackoutMonthly = msgs * (carrierShare * smsRcsUnit + offloadShare * 0.0004);
  const delta = Math.max(0, Math.round((blackoutMonthly - blooioMonthly) * 10_000) / 10_000);
  const total = Math.round((baseline + delta) * 10_000) / 10_000;
  return {
    baselineTechCogsPerMauUsd: baseline,
    blackoutDeltaPerMauUsd: delta,
    totalBlackoutTechCogsPerMauUsd: total,
    withinTargetBudget: delta <= 0.14 && total <= 1.06,
  };
}
