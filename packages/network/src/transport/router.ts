import { normalizeAddress } from "../../../blooio/src/phone.ts";
import type { Clock } from "../../../core/src/clock.ts";
import { LeakGuard } from "../../../core/src/guard.ts";
import {
  brandSenderFirewallOk,
  channelExpressConsentAllows,
  selectFailoverChannel,
  senderPoolsIsolated,
  type SenderPool,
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
  type AdapterSendRequest,
  type AdapterSendResponse,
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
const REQUIRED_BRAND_IDS: readonly BrandAppId[] = ["ntwrk", "slop", "peon", "friends"];

function isKnownBrandAppId(brand: unknown): brand is BrandAppId {
  return typeof brand === "string" && (REQUIRED_BRAND_IDS as readonly string[]).includes(brand);
}

function normalizeSenderPoolForFirewall(
  pool: BrandSenderPool | undefined,
): { readonly spec: SenderPool; readonly emailFrom: string } | null {
  if (!pool || typeof pool !== "object" || !isKnownBrandAppId(pool.brand)) {
    return null;
  }
  if (
    typeof pool.phoneNumber !== "string" ||
    typeof pool.campaignId !== "string" ||
    typeof pool.rcsAgentId !== "string" ||
    typeof pool.whatsappSenderId !== "string" ||
    typeof pool.emailFrom !== "string"
  ) {
    return null;
  }
  const rawPhone = pool.phoneNumber.trim();
  if (!rawPhone) return null;
  const phoneNumber = normalizeAddress(rawPhone).trim().toLowerCase();
  const campaignId = pool.campaignId.trim().toLowerCase();
  const rcsAgentId = pool.rcsAgentId.trim().toLowerCase();
  const whatsappSenderId = pool.whatsappSenderId.trim().toLowerCase();
  const emailFrom = pool.emailFrom.trim().toLowerCase();
  if (!phoneNumber || !campaignId || !rcsAgentId || !whatsappSenderId || !emailFrom || !emailFrom.includes("@")) {
    return null;
  }
  return {
    spec: {
      brand: toSpecBrandFamily(pool.brand),
      phoneNumber,
      campaignId,
      rcsAgentId,
      whatsappSenderId,
    },
    emailFrom,
  };
}

function poolsIsolatedNormalized(a: BrandSenderPool, b: BrandSenderPool): boolean {
  const normA = normalizeSenderPoolForFirewall(a);
  const normB = normalizeSenderPoolForFirewall(b);
  if (!normA || !normB) return false;
  return (
    senderPoolsIsolated(normA.spec, normB.spec) &&
    (normA.spec.brand === normB.spec.brand || normA.emailFrom !== normB.emailFrom)
  );
}

function assertValidQuietWindow(window: QuietWindow | undefined): void {
  if (window === undefined) return;
  if (
    typeof window.startHour !== "number" ||
    !Number.isFinite(window.startHour) ||
    window.startHour < 0 ||
    window.startHour > 24 ||
    typeof window.endHour !== "number" ||
    !Number.isFinite(window.endHour) ||
    window.endHour < 0 ||
    window.endHour > 24
  ) {
    throw new RangeError("Invalid quietWindow: startHour and endHour must be finite numbers in [0, 24].");
  }
}

function computeSendFingerprint(msg: TransportMessage): string {
  return hashConsentField(
    JSON.stringify([
      "transport-send-v1",
      msg.brand,
      hashPhoneIdentifier(msg.recipient),
      typeof msg.personId === "string" ? msg.personId.trim() : "",
      msg.kind ?? "transactional",
      msg.text,
    ]),
  );
}

export function assertBrandSenderFirewall(
  pools: Readonly<Record<BrandAppId, BrandSenderPool>>,
): void {
  if (!pools || typeof pools !== "object") {
    throw new BrandSenderFirewallError("Brand sender firewall violation: missing sender pools map.");
  }
  for (const key of Object.keys(pools)) {
    if (!isKnownBrandAppId(key)) {
      throw new BrandSenderFirewallError(`Brand sender firewall violation: unknown brand slot '${key}'.`);
    }
  }
  const entries: [BrandAppId, BrandSenderPool][] = [];
  for (const brand of REQUIRED_BRAND_IDS) {
    if (!Object.hasOwn(pools, brand)) {
      throw new BrandSenderFirewallError(`Brand sender firewall violation: missing required brand slot '${brand}'.`);
    }
    const pool = pools[brand];
    const norm = normalizeSenderPoolForFirewall(pool);
    if (!norm) {
      throw new BrandSenderFirewallError(
        `Brand sender firewall violation: slot '${brand}' has invalid or blank sender credentials.`,
      );
    }
    if (!brandSenderFirewallOk(toSpecBrandFamily(brand), norm.spec.brand)) {
      throw new BrandSenderFirewallError(
        `Brand sender firewall violation: slot '${brand}' mapped to pool brand '${pool.brand}'.`,
      );
    }
    entries.push([brand, pool]);
  }
  for (let i = 0; i < entries.length; i++) {
    const [, a] = entries[i]!;
    for (let j = i + 1; j < entries.length; j++) {
      const [, b] = entries[j]!;
      if (!poolsIsolatedNormalized(a, b)) {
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
  private readonly deliveredReceipts = new Map<string, { fingerprint: string; receipt: TransportSendResult }>();
  private readonly inFlightSends = new Map<
    string,
    { fingerprint: string; promise: Promise<TransportSendResult> }
  >();
  private readonly opts: MultiChannelRouterOptions;

  constructor(opts: MultiChannelRouterOptions) {
    this.opts = opts;
    assertValidQuietWindow(opts.quietWindow);
    const rawPools = opts.senderPools ?? DEFAULT_BRAND_SENDER_POOLS;
    assertBrandSenderFirewall(rawPools);
    this.senderPools = Object.freeze({
      ntwrk: Object.freeze({ ...rawPools.ntwrk }),
      slop: Object.freeze({ ...rawPools.slop }),
      peon: Object.freeze({ ...rawPools.peon }),
      friends: Object.freeze({ ...rawPools.friends }),
    });
    for (const adapter of opts.adapters) {
      this.adapters.set(adapter.channel, adapter);
    }
  }

  getSenderPool(brand: BrandAppId): BrandSenderPool {
    return this.senderPools[brand];
  }

  private isValidSendTimeSenderPool(brand: BrandAppId, pool: BrandSenderPool | undefined): pool is BrandSenderPool {
    if (!isKnownBrandAppId(brand)) return false;
    const norm = normalizeSenderPoolForFirewall(pool);
    if (!norm || !pool) return false;
    if (!brandSenderFirewallOk(toSpecBrandFamily(brand), norm.spec.brand)) {
      return false;
    }
    for (const otherBrand of REQUIRED_BRAND_IDS) {
      if (otherBrand === brand) continue;
      if (!poolsIsolatedNormalized(pool, this.senderPools[otherBrand])) {
        return false;
      }
    }
    return true;
  }

  private async propagateStopToTwin(phone: string, proofId: string, stopRecordedAtMs: number): Promise<void> {
    if (!this.opts.channelsTwinBaseUrl) return;
    const records = await this.opts.consentStore.listProofs(phone);
    if (
      records.some((row) =>
        channelExpressConsentAllows(row.action === "opt_in", true, row.recordedAtMs, stopRecordedAtMs),
      )
    ) {
      return;
    }
    const fetchFn = this.opts.fetchImpl ?? fetch;
    const base = this.opts.channelsTwinBaseUrl.replace(/\/+$/, "");
    await fetchFn(`${base}/mock/channels/opt-out`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
      headers: { "content-type": "application/json", "idempotency-key": proofId },
      body: JSON.stringify({ to: phone, action: "stop" }),
    }).catch(() => undefined);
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
    await this.propagateStopToTwin(input.phone, proof.id, proof.recordedAtMs);
    return { stopped: true, reason: match.reason };
  }

  async send(msg: TransportMessage): Promise<TransportSendResult> {
    const atMs = this.opts.clock.now();

    if (typeof msg.idempotencyKey !== "string" || !msg.idempotencyKey.trim()) {
      return {
        ok: false,
        idempotencyKey: typeof msg.idempotencyKey === "string" ? msg.idempotencyKey : "",
        brand: msg.brand,
        fallbackUsed: false,
        suppressedReason: "invalid_idempotency_key",
        attempts: [],
        atMs,
      };
    }

    const idemKey = msg.idempotencyKey.trim();
    const fingerprint = computeSendFingerprint(msg);

    const existing = this.deliveredReceipts.get(idemKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          idempotencyKey: msg.idempotencyKey,
          brand: msg.brand,
          fallbackUsed: false,
          suppressedReason: "idempotency_conflict",
          attempts: [],
          atMs,
        };
      }
      return { ...existing.receipt, duplicateSuppressed: true };
    }

    const active = this.inFlightSends.get(idemKey);
    if (active) {
      if (active.fingerprint !== fingerprint) {
        return {
          ok: false,
          idempotencyKey: msg.idempotencyKey,
          brand: msg.brand,
          fallbackUsed: false,
          suppressedReason: "idempotency_conflict",
          attempts: [],
          atMs,
        };
      }
      const settled = await active.promise;
      return settled.ok ? { ...settled, duplicateSuppressed: true } : settled;
    }

    const promise = this.executeSend(msg, idemKey, fingerprint, atMs);
    this.inFlightSends.set(idemKey, { fingerprint, promise });
    try {
      return await promise;
    } finally {
      this.inFlightSends.delete(idemKey);
    }
  }

  private async executeSend(
    msg: TransportMessage,
    idemKey: string,
    fingerprint: string,
    atMs: number,
  ): Promise<TransportSendResult> {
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

    const senderPool = msg.senderPoolOverride ?? (isKnownBrandAppId(msg.brand) ? this.senderPools[msg.brand] : undefined);
    if (!this.isValidSendTimeSenderPool(msg.brand, senderPool)) {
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

    const kind = msg.kind ?? "transactional";
    if (kind !== "reply" && kind !== "compliance" && kind !== "safety" && msg.timeZone !== undefined) {
      const tz = typeof msg.timeZone === "string" ? msg.timeZone.trim() : "";
      if (!tz || !isValidTimeZone(tz)) {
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
      if (isQuietAt(atMs, tz, this.opts.quietWindow)) {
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

      const sendWithEnv = adapter as OutboundTransport & {
        send(
          r: AdapterSendRequest & { readonly env?: Record<string, string | undefined> },
        ): Promise<AdapterSendResponse>;
      };
      const res = await sendWithEnv.send({ message: msg, senderPool, atMs, env });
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
        this.deliveredReceipts.set(idemKey, { fingerprint, receipt });
        return receipt;
      }

      if (res.stopPropagated) {
        const stopProof = await this.opts.consentStore.recordUniversalStop({
          personId: msg.personId,
          phone: msg.recipient,
          channelType: candidate,
          brandFamily: msg.brand,
          source: `carrier_stop:${adapter.provider}`,
          revocationText: `carrier_error_${String(res.errorCode ?? "OPTED_OUT")}`,
          revocationPhraseKind: `carrier_${String(res.errorCode ?? "OPTED_OUT")}`,
          atMs,
        });
        await this.propagateStopToTwin(msg.recipient, stopProof.id, stopProof.recordedAtMs);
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
