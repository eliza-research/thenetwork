import type {
  BrandFamily,
  SenderPool,
  TransportChannel,
} from "../../../core/src/generated/channelTransport.ts";
import type { AppId } from "../../../platform/src/apps.ts";

export type BrandAppId = AppId;

export type TransportChannelId =
  | "blooio"
  | "twilio_rcs"
  | "twilio_sms"
  | "whatsapp"
  | "telegram"
  | "mcp"
  | "web_email";

export const TRANSPORT_CHANNELS: readonly TransportChannelId[] = [
  "blooio",
  "twilio_rcs",
  "twilio_sms",
  "whatsapp",
  "telegram",
  "mcp",
  "web_email",
];

export const DEFAULT_FAILOVER_ORDER: readonly TransportChannelId[] = [
  "blooio",
  "twilio_rcs",
  "twilio_sms",
  "whatsapp",
  "telegram",
  "mcp",
  "web_email",
];

export function toSpecBrandFamily(brand: BrandAppId): BrandFamily {
  switch (brand) {
    case "ntwrk":
      return "BrandNtwrk";
    case "slop":
      return "BrandSlop";
    case "peon":
      return "BrandPeon";
    case "friends":
      return "BrandFriends";
    default:
      throw new Error(`unknown brand: ${String(brand)}`);
  }
}

export function fromSpecBrandFamily(brand: BrandFamily): BrandAppId {
  switch (brand) {
    case "BrandNtwrk":
      return "ntwrk";
    case "BrandSlop":
      return "slop";
    case "BrandPeon":
      return "peon";
    case "BrandFriends":
      return "friends";
  }
}

export function toSpecChannel(ch: TransportChannelId): TransportChannel {
  switch (ch) {
    case "blooio":
      return "ChannelBlooio";
    case "twilio_rcs":
      return "ChannelTwilioRcs";
    case "twilio_sms":
      return "ChannelTwilioSms";
    case "whatsapp":
      return "ChannelWhatsApp";
    case "telegram":
      return "ChannelTelegram";
    case "mcp":
      return "ChannelMcp";
    case "web_email":
      return "ChannelWebEmail";
    default:
      throw new Error(`unknown channel: ${String(ch)}`);
  }
}

export function fromSpecChannel(ch: TransportChannel): TransportChannelId {
  switch (ch) {
    case "ChannelBlooio":
      return "blooio";
    case "ChannelTwilioRcs":
      return "twilio_rcs";
    case "ChannelTwilioSms":
      return "twilio_sms";
    case "ChannelWhatsApp":
      return "whatsapp";
    case "ChannelTelegram":
      return "telegram";
    case "ChannelMcp":
      return "mcp";
    case "ChannelWebEmail":
      return "web_email";
    default:
      throw new Error(`unknown spec channel: ${String(ch)}`);
  }
}

export interface BrandSenderPool {
  readonly brand: BrandAppId;
  readonly phoneNumber: string;
  readonly campaignId: string;
  readonly rcsAgentId: string;
  readonly whatsappSenderId: string;
  readonly emailFrom: string;
}

export function toSpecSenderPool(pool: BrandSenderPool): SenderPool {
  return {
    brand: toSpecBrandFamily(pool.brand),
    phoneNumber: pool.phoneNumber,
    campaignId: pool.campaignId,
    rcsAgentId: pool.rcsAgentId,
    whatsappSenderId: pool.whatsappSenderId,
  };
}

export type TransportMessageKind =
  | "proactive"
  | "transactional"
  | "reply"
  | "compliance"
  | "safety";

export interface TransportMessage {
  readonly idempotencyKey: string;
  readonly personId: string;
  readonly brand: BrandAppId;
  /** Recipient E.164 phone (primary identity key for TCPA consent and STOP suppression). */
  readonly recipient: string;
  /** Optional email address for WebPwaEmailAdapter fallback. */
  readonly email?: string;
  /** Optional Telegram chat ID for TelegramOptInAdapter fallback. */
  readonly telegramChatId?: string;
  readonly text: string;
  readonly preferredChannel?: TransportChannelId;
  readonly kind?: TransportMessageKind;
  readonly timeZone?: string;
  readonly templateName?: string;
  readonly richCard?: Record<string, unknown>;
  readonly within24hWindow?: boolean;
  readonly campaignVerified?: boolean;
  readonly rcsCapable?: boolean;
  readonly telegramBlocked?: boolean;
  /** Optional explicit override of sender pool (must still satisfy Brand Sender Firewall). */
  readonly senderPoolOverride?: BrandSenderPool;
  readonly leakContext?: {
    readonly exceptOwner?: string;
    readonly contactAllow?: readonly string[];
    readonly contacts?: boolean;
  };
}

export interface AdapterSendRequest {
  readonly message: TransportMessage;
  readonly senderPool: BrandSenderPool;
  readonly atMs: number;
}

export interface AdapterSendResponse {
  readonly ok: boolean;
  readonly providerMessageId?: string;
  readonly errorCode?: string | number;
  readonly errorMessage?: string;
  /** True when the remote carrier/channel rejected due to STOP (e.g. Twilio 21610 / OPTED_OUT). */
  readonly stopPropagated?: boolean;
  readonly costUsd?: number;
}

export interface OutboundTransport {
  readonly channel: TransportChannelId;
  readonly provider: string;
  readonly costChannelTag: string;
  readonly defaultUnitCostUsd: number;
  isAvailable(env?: Record<string, string | undefined>): boolean;
  send(req: AdapterSendRequest): Promise<AdapterSendResponse>;
}

export interface TransportAttempt {
  readonly channel: TransportChannelId;
  readonly ok: boolean;
  readonly errorCode?: string | number;
  readonly errorMessage?: string;
}

export interface TransportSendResult {
  readonly ok: boolean;
  readonly idempotencyKey: string;
  readonly brand: BrandAppId;
  readonly deliveredChannel?: TransportChannelId;
  readonly providerMessageId?: string;
  readonly senderPool?: BrandSenderPool;
  readonly fallbackUsed: boolean;
  readonly duplicateSuppressed?: boolean;
  readonly suppressedReason?: string;
  readonly leakReasons?: string[];
  readonly attempts: readonly TransportAttempt[];
  readonly costUsd?: number;
  readonly atMs: number;
}
