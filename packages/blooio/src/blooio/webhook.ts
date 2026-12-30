// Blooio webhook verification and parsing.
//
// Signature (docs: guides/webhook-signatures): header `X-Blooio-Signature: t=<unix seconds>,v1=<hex>`
// where v1 = HMAC-SHA256(secret, `${t}.${rawBody}`). Reject anything older than 300 s.
// Always verify against the RAW body bytes, never re-serialized JSON.
//
// Payload versions handled:
//   - 2026-10-01 (latest): envelope { id, type, api_version, created_at(ms), organization_id, data }
//   - 2026-09-01 (baseline; what existing Eliza subscriptions are pinned to): same envelope, data may carry
//     legacy fields (`id` instead of `message_id`, `external_id`, `internal_id`, `chat_guid`)
//   - legacy v2 flat body: { event, message_id, external_id, internal_id, text, protocol, is_group, timestamp }
//
// Dedupe: the envelope `id` is identical on every retry and replay. `X-Blooio-Delivery` identifies one delivery
// (stable across its retries, new on replay), so it is NOT the dedupe key.

import { createHmac, timingSafeEqual } from "node:crypto";
import { isDevLoopbackUrl, type DevLoopbackEnv } from "@thenetwork/core";
import { toStatus, toTransport } from "./client.ts";
import type { ChannelEvent, InboundMessage } from "../types.ts";

export const SIGNATURE_HEADER = "x-blooio-signature";
export const DELIVERY_HEADER = "x-blooio-delivery";
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "missing" | "malformed" | "stale" | "mismatch" };

export function signBlooioPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const sig = createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`).digest("hex");
  return `t=${timestampSeconds},v1=${sig}`;
}

const CANONICAL_UNIX_SECONDS_RE = /^(?:0|[1-9]\d*)$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

export function verifyBlooioSignature(
  secret: string,
  header: string | null | undefined,
  rawBody: string,
  nowSeconds: number,
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): SignatureResult {
  if (!secret || !header || !header.trim()) return { ok: false, reason: "missing" };
  const parts = header.split(",").map((p) => p.trim());
  const timestamps = parts.filter((p) => p.startsWith("t=")).map((p) => p.slice(2));
  // Several v1= entries may appear during a future rotation; accept if any matches.
  const sigs = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  const t = timestamps[0];
  if (
    timestamps.length !== 1 ||
    t === undefined ||
    !CANONICAL_UNIX_SECONDS_RE.test(t) ||
    sigs.length === 0 ||
    !sigs.every((s) => HEX_SHA256_RE.test(s))
  ) {
    return { ok: false, reason: "malformed" };
  }
  const ts = Number(t);
  if (!Number.isSafeInteger(ts)) return { ok: false, reason: "malformed" };
  if (
    !Number.isFinite(nowSeconds) ||
    !Number.isFinite(toleranceSeconds) ||
    toleranceSeconds < 0 ||
    Math.abs(nowSeconds - ts) > toleranceSeconds
  ) {
    return { ok: false, reason: "stale" };
  }
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  for (const s of sigs) {
    if (timingSafeEqual(Buffer.from(s, "hex"), expected)) return { ok: true, timestamp: ts };
  }
  return { ok: false, reason: "mismatch" };
}

export const MEDIA_HOST_ALLOWLIST = ["blooio.com", "backend.blooio.com", "api.blooio.com", "media.blooio.com"];
export function isAllowedMediaUrl(value: string, env: DevLoopbackEnv = process.env): boolean {
  try {
    const u = new URL(value);
    if (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      u.port === "" &&
      MEDIA_HOST_ALLOWLIST.some((d) => {
        const host = u.hostname.replace(/\.+$/, "");
        return host === d || host.endsWith(`.${d}`);
      })
    ) {
      return true;
    }
    return isDevLoopbackUrl(value, env);
  } catch {
    return false;
  }
}

type Obj = Record<string, unknown>;
const isPlainObject = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const toMs = (v: number | undefined, fallback: number): number =>
  v === undefined || v <= 0 ? fallback : v < 100_000_000_000 ? v * 1000 : v;

/**
 * Inbound attachments carry a MIME `media_type` (docs/research/blooio.md). Only image attachments are
 * media for the photo intake: a video, voice note or document must not be fetched as a photo, occupy
 * one of the four photo slots, or draw a "send a JPEG" reply to a message that was never a photo.
 * Image types the intake cannot store (HEIC, GIF) stay, so the sender still gets that guidance, and
 * attachments with no usable type (legacy string form, missing field, generic octet-stream) stay too:
 * the intake sniffs the bytes either way.
 */
const isImageAttachment = (a: Obj): boolean => {
  const type = str(a.media_type)?.toLowerCase().split(";")[0]?.trim();
  if (!type || !type.includes("/")) return true;
  return type.startsWith("image/") || type === "application/octet-stream";
};

function mediaUrls(attachments: unknown, env: DevLoopbackEnv = process.env): string[] {
  if (!Array.isArray(attachments)) return [];
  return [...new Set(attachments
    .map((a) => (typeof a === "string" ? a.trim() : isPlainObject(a) && isImageAttachment(a) ? str(a.url) : undefined))
    .filter((u): u is string => !!u && isAllowedMediaUrl(u, env)))];
}

export function parseBlooioWebhook(rawBody: string, nowMs: number, env: DevLoopbackEnv = process.env): ChannelEvent {
  const body = JSON.parse(rawBody) as unknown;
  if (!isPlainObject(body)) return { kind: "ignored", type: "unknown", reason: "not an object" };

  if (typeof body.event === "string" && !("data" in body)) return parseLegacyV2(body, nowMs, env);

  const type = (str(body.type) ?? "unknown").toLowerCase();
  const eventId = str(body.id);
  const at = toMs(num(body.created_at), nowMs);
  const d = isPlainObject(body.data) ? body.data : {};

  if (type === "message.received") {
    const messageId = str(d.message_id) ?? str(d.id);
    const contact = isPlainObject(d.contact) ? d.contact : {};
    const from = str(d.sender) ?? str(contact.identifier) ?? str(d.external_id);
    if (!messageId) return { kind: "ignored", eventId, type, reason: "missing message id" };
    if (!from) return { kind: "ignored", eventId, type, reason: "missing sender" };
    const group = isPlainObject(d.group) ? d.group : null;
    const chatId = str(d.chat_id) ?? from;
    const text = typeof d.text === "string" ? d.text : "";
    const media = mediaUrls(d.attachments, env);
    if (!text.trim() && media.length === 0) return { kind: "ignored", eventId, type, reason: "empty message" };
    const msg: InboundMessage = {
      kind: "message",
      channel: str(d.channel_type)?.toLowerCase() === "twilio" ? "twilio" : "blooio",
      messageId,
      eventId,
      from,
      to: str(d.recipient) ?? str(d.channel_address) ?? str(d.internal_id) ?? null,
      chatId,
      isGroup: group !== null || d.is_group === true || /^grp_/i.test(chatId),
      groupId: group ? str(group.group_id) : undefined,
      text,
      mediaUrls: media,
      transport: toTransport(d.protocol) ?? "unknown",
      replyToMessageId: str(d.reply_to_message_id),
      receivedAt: at,
    };
    return msg;
  }

  if (type === "message.queued" || type === "message.sent" || type === "message.delivered" || type === "message.read" || type === "message.failed") {
    const providerMessageId = str(d.message_id) ?? str(d.id);
    if (!providerMessageId) return { kind: "ignored", eventId, type, reason: "missing message id" };
    const err = isPlainObject(d.error) ? d.error : {};
    return {
      kind: "status",
      channel: str(d.channel_type)?.toLowerCase() === "twilio" ? "twilio" : "blooio",
      eventId,
      providerMessageId,
      chatId: str(d.chat_id),
      status: toStatus(type.slice("message.".length)),
      transport: toTransport(d.protocol),
      errorCode: str(err.code),
      errorMessage: str(err.message),
      at,
    };
  }

  if (type === "message.reaction") {
    const contact = isPlainObject(d.contact) ? d.contact : {};
    const from = str(d.sender) ?? str(contact.identifier);
    if ((typeof d.direction === "string" && d.direction.trim().toLowerCase() === "outbound") || !from) return { kind: "ignored", eventId, type, reason: "own or anonymous reaction" };
    return {
      kind: "reaction", channel: "blooio", eventId, chatId: str(d.chat_id) ?? from, from,
      reaction: str(d.reaction) ?? "", targetMessageId: str(d.target_message_id) ?? str(d.message_id), at,
    };
  }

  if (type === "typing.started" || type === "typing.stopped") {
    const contact = isPlainObject(d.contact) ? d.contact : {};
    const from = str(d.sender) ?? str(contact.identifier);
    const chatId = str(d.chat_id);
    if (!from || !chatId) return { kind: "ignored", eventId, type, reason: "incomplete typing event" };
    return { kind: "typing", channel: "blooio", eventId, chatId, from, state: type === "typing.started" ? "started" : "stopped", at };
  }

  if (type.startsWith("safety.")) {
    return {
      kind: "safety", channel: "blooio", eventId, type,
      action: str(d.action), previousAction: str(d.previous_action),
      reasons: isPlainObject(d.reasons) ? d.reasons : undefined,
      line: str(d.phone_number) ?? str(d.channel_address) ?? str(d.channel_id), at,
    };
  }

  return { kind: "ignored", eventId, type, reason: "unhandled event type" };
}

function parseLegacyV2(b: Obj, nowMs: number, env: DevLoopbackEnv = process.env): ChannelEvent {
  const type = String(b.event).trim().toLowerCase();
  const messageId = str(b.message_id);
  const at = toMs(num(b.received_at) ?? num(b.timestamp), nowMs);
  if (type === "message.received") {
    const from = str(b.sender) ?? str(b.external_id);
    if (!messageId || !from) return { kind: "ignored", type, reason: "missing message id or sender" };
    const chatId = str(b.chat_id) ?? from;
    const text = typeof b.text === "string" ? b.text : "";
    const media = mediaUrls(b.attachments, env);
    if (!text.trim() && media.length === 0) return { kind: "ignored", type, reason: "empty message" };
    return {
      kind: "message", channel: "blooio", messageId, eventId: undefined, from, to: str(b.internal_id) ?? null, chatId,
      isGroup: b.is_group === true || /^grp_/i.test(chatId), text, mediaUrls: media,
      transport: toTransport(b.protocol) ?? "unknown", receivedAt: at,
    };
  }
  if (/^message\.(sent|delivered|read|failed|queued)$/.test(type) && messageId) {
    return { kind: "status", channel: "blooio", providerMessageId: messageId, status: toStatus(type.slice(8)), transport: toTransport(b.protocol), at };
  }
  return { kind: "ignored", type, reason: "unhandled legacy event" };
}

/**
 * Keys to dedupe a delivery on. The envelope id catches provider retries/replays; the message id also catches the
 * same inbound arriving through two subscriptions (e.g. an org-wide and a key-scoped webhook both pointing at us)
 * or through a legacy v2 body without an envelope id. An event is a duplicate if ANY key was seen.
 */
export function dedupeKeysFor(ev: ChannelEvent): string[] {
  const keys: string[] = [];
  if (ev.eventId) keys.push(`evt:${ev.eventId}`);
  if (ev.kind === "message") keys.push(`msg:${ev.channel}:${ev.messageId}`);
  if (ev.kind === "status") keys.push(`st:${ev.channel}:${ev.providerMessageId}:${ev.status}`);
  if (ev.kind === "reaction") keys.push(`rx:${ev.chatId}:${ev.from}:${ev.targetMessageId ?? ""}:${ev.reaction}:${ev.at}`);
  if (ev.kind === "typing") keys.push(`ty:${ev.chatId}:${ev.from}:${ev.state}:${ev.at}`);
  return keys;
}
