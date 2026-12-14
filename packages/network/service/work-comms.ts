import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  LeakGuard,
  clauseRefusalStops,
  isGlobalOptOutText,
  singleEmailMailbox,
  stripQuotedInboundText,
  resolveDevLoopbackUrl,
  resolvePublicHttpsUrl,
  type AppId,
  type Clock,
  type DevLoopbackEnv,
  type MemberId,
} from "@thenetwork/core";
import { isValidWorkVideoLink, type VideoMeetingUpdateRequest } from "../src/network.ts";

export interface WorkEmailDispatchRequest {
  readonly oppId: string;
  readonly app: AppId;
  readonly candidateId: MemberId;
  readonly managerId: MemberId;
  readonly candidateEmail: string;
  readonly managerEmail: string;
  readonly subject: string;
  readonly text?: string;
  readonly at: number;
}

export interface WorkEmailDispatchResult {
  readonly ok: boolean;
  readonly id?: string;
  readonly sentAt?: number;
  readonly uncertain?: boolean;
  readonly error?: string;
}

export interface VideoMeetingDispatchRequest {
  readonly oppId: string;
  readonly app: AppId;
  readonly candidateId: MemberId;
  readonly managerId: MemberId;
  readonly startAt: number;
  readonly durationMinutes?: number;
  readonly title: string;
}

export type { VideoMeetingUpdateRequest };

export interface VideoMeetingDispatchResult {
  readonly ok: boolean;
  readonly uncertain?: boolean;
  readonly id?: string;
  readonly url?: string;
  readonly error?: string;
}

export interface WorkEmailTransport {
  send(req: WorkEmailDispatchRequest): Promise<WorkEmailDispatchResult>;
}

export interface VideoMeetingTransport {
  create(req: VideoMeetingDispatchRequest): Promise<VideoMeetingDispatchResult>;
  update?(req: VideoMeetingUpdateRequest): Promise<VideoMeetingDispatchResult>;
}

export interface WorkEmailBounceEvent {
  readonly app?: string;
  readonly emailId?: string;
  readonly oppId?: string;
  readonly email?: string;
  readonly messageId?: string;
  readonly reason?: string;
}

const DEFAULT_RESEND_URL = "https://api.resend.com/emails";
const DEFAULT_VIDEO_URL = "https://api.daily.co/v1";
const DEFAULT_WORK_EMAIL_FROM = "intros@peon.biz";
const REQUEST_TIMEOUT_MS = 10_000;

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function workEmailEndpoint(base: string): string {
  const clean = trimTrailingSlash(base);
  if (clean.endsWith("/send") || clean.endsWith("/emails")) return clean;
  return `${clean}/send`;
}

function videoMeetingsEndpoint(base: string, dailyMode: boolean): string {
  const clean = trimTrailingSlash(base);
  if (dailyMode) {
    if (clean.endsWith("/rooms")) return clean;
    return `${clean}/rooms`;
  }
  if (clean.endsWith("/meetings") || clean.endsWith("/rooms")) return clean;
  return `${clean}/meetings`;
}

function isResendEndpoint(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === "api.resend.com";
  } catch {
    return false;
  }
}

const DAILY_MAX_ROOM_NAME_LEN = 41;

export function dailyRoomName(oppId: string): string {
  const slug = oppId.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) return "ntwrk-room";
  const direct = `ntwrk-${slug}`;
  if (direct.length <= DAILY_MAX_ROOM_NAME_LEN) return direct;
  const hash = createHash("sha256").update(oppId).digest("hex").slice(0, 12);
  // "ntwrk-" (6) + prefix (<= 22) + "-" (1) + hash (12) = <= 41 chars
  const prefix = slug.slice(0, DAILY_MAX_ROOM_NAME_LEN - 6 - 1 - hash.length).replace(/-+$/, "");
  return prefix ? `ntwrk-${prefix}-${hash}` : `ntwrk-${hash}`;
}

function dailyMeetingTokensEndpoint(meetingsUrl: string): string {
  const clean = trimTrailingSlash(meetingsUrl);
  if (clean.endsWith("/rooms")) return `${clean.slice(0, -"/rooms".length)}/meeting-tokens`;
  return `${clean}/meeting-tokens`;
}

function attachDailyMeetingToken(roomUrl: string, token: string): string {
  try {
    const parsed = new URL(roomUrl);
    parsed.searchParams.set("t", token);
    return parsed.toString();
  } catch {
    return roomUrl;
  }
}

export function workEmailTagValue(oppId: string): string {
  return oppId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);
}

function isDailyVideoProvider(url: string, env: Record<string, string | undefined>): boolean {
  if (env.VIDEO_MEETING_PROVIDER?.trim().toLowerCase() === "daily") return true;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() === "api.daily.co") return true;
    if (parsed.pathname.replace(/\/+$/, "").endsWith("/rooms")) return true;
  } catch {
    // ignore invalid url
  }
  return false;
}

const WORK_COMMS_BASELINE_GUARD = new LeakGuard({ canaryShapes: true, contacts: true });

export function checkWorkCommsTextBaseline(text: string): string[] {
  return WORK_COMMS_BASELINE_GUARD.check(text, { contacts: true });
}

function resolveDevMockBaseUrl(
  env: DevLoopbackEnv & Record<string, string | undefined>,
): string | undefined {
  const mode = (env.PLATFORM_ENV ?? env.NODE_ENV ?? "").trim().toLowerCase();
  if (mode === "production" || mode === "staging" || mode === "prod") return undefined;
  const raw = env.MOCK_SERVICES_URL?.trim() || env.MARKETING_MOCK_BASE_URL?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return raw.replace(/\/+$/, "");
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function workEmailTransportFromEnv(
  env: DevLoopbackEnv & Record<string, string | undefined>,
  clock: Clock,
  fetchImpl: typeof fetch = fetch,
): WorkEmailTransport | undefined {
  const mockBase = resolveDevMockBaseUrl(env);
  const apiKey =
    env.WORK_EMAIL_API_KEY?.trim() ||
    env.RESEND_API_KEY?.trim() ||
    (mockBase ? "mock-work-email-key" : undefined);
  const rawUrl =
    env.WORK_EMAIL_API_URL?.trim() ||
    (mockBase ? `${mockBase}/work-comms/work-email/send` : undefined);
  if (!apiKey && !rawUrl) return undefined;
  if (!apiKey) return undefined;
  let endpoint: string;
  if (rawUrl) {
    const validated = resolvePublicHttpsUrl(rawUrl, { allowDevLoopback: true, env });
    if (!validated) return undefined;
    endpoint = workEmailEndpoint(resolveDevLoopbackUrl(validated, validated, env));
  } else {
    endpoint = workEmailEndpoint(DEFAULT_RESEND_URL);
  }
  const resendMode = isResendEndpoint(endpoint);
  const from = env.WORK_EMAIL_FROM?.trim() || DEFAULT_WORK_EMAIL_FROM;
  return {
    async send(req: WorkEmailDispatchRequest): Promise<WorkEmailDispatchResult> {
      const bodyText = req.text?.trim()
        || `Hi both — connecting you on ${req.subject}. Reply all on this thread to coordinate next steps.`;
      if (checkWorkCommsTextBaseline(`${req.subject}\n${bodyText}`).length > 0) {
        return { ok: false, error: "leak_guard_blocked" };
      }
      const cand = req.candidateEmail.trim();
      const mgr = req.managerEmail.trim();
      const sameRecipient = cand.toLowerCase() === mgr.toLowerCase();
      const idempotencyKey = `work-email:${req.app}:${req.oppId}`;
      const payload = {
        from,
        to: [cand],
        ...(sameRecipient ? {} : { cc: [mgr] }),
        subject: req.subject,
        text: bodyText,
        tags: [
          { name: "opportunity_id", value: workEmailTagValue(req.oppId) },
          { name: "app", value: req.app },
        ],
        ...(resendMode ? {} : { opportunityId: req.oppId, idempotencyKey }),
      };
      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            "idempotency-key": idempotencyKey,
            "user-agent": "thenetwork/1.0",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) return {
          ok: false, error: `http_${res.status}`,
          ...(res.status >= 500 || [408, 409, 429].includes(res.status) ? { uncertain: true } : {}),
        };
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (data.ok === false) {
          return { ok: false, error: typeof data.error === "string" ? data.error : "provider_rejected" };
        }
        const id = typeof data.id === "string"
          ? data.id
          : typeof data.messageId === "string"
            ? data.messageId
            : undefined;
        if (!id?.trim() && data.ok !== true) return { ok: false, uncertain: true, error: "missing_receipt" };
        const sentAt = typeof data.sentAt === "number" && Number.isFinite(data.sentAt)
          ? data.sentAt
          : clock.now();
        return { ok: true, ...(id ? { id } : {}), sentAt };
      } catch (err) {
        return { ok: false, uncertain: true, error: err instanceof Error ? err.message : "network_error" };
      }
    },
  };
}

export function videoMeetingTransportFromEnv(
  env: DevLoopbackEnv & Record<string, string | undefined>,
  _clock: Clock,
  fetchImpl: typeof fetch = fetch,
): VideoMeetingTransport | undefined {
  const mockBase = resolveDevMockBaseUrl(env);
  const apiKey =
    env.VIDEO_MEETING_API_KEY?.trim() ||
    env.DAILY_API_KEY?.trim() ||
    (mockBase ? "mock-video-key" : undefined);
  const rawUrl =
    env.VIDEO_MEETING_API_URL?.trim() ||
    (mockBase ? `${mockBase}/work-comms/meetings` : DEFAULT_VIDEO_URL);
  if (!apiKey) return undefined;
  const validated = resolvePublicHttpsUrl(rawUrl, { allowDevLoopback: true, env });
  if (!validated) return undefined;
  const resolvedBase = resolveDevLoopbackUrl(validated, validated, env);
  const dailyMode = isDailyVideoProvider(resolvedBase, env);
  const meetingsUrl = videoMeetingsEndpoint(resolvedBase, dailyMode);
  const dailyTokensUrl = dailyMode ? dailyMeetingTokensEndpoint(meetingsUrl) : undefined;

  async function withDailyMeetingToken(
    roomName: string,
    roomUrl: string,
    nbf: number,
    exp: number,
  ): Promise<string> {
    if (!dailyMode || !dailyTokensUrl || !roomName) return roomUrl;
    try {
      const tokenRes = await fetchImpl(dailyTokensUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
          "user-agent": "thenetwork/1.0",
        },
        body: JSON.stringify({
          properties: {
            room_name: roomName,
            nbf,
            exp,
            eject_at_token_exp: true,
          },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!tokenRes.ok) {
        await tokenRes.body?.cancel().catch(() => {});
        return roomUrl;
      }
      const tokenData = (await tokenRes.json().catch(() => ({}))) as Record<string, unknown>;
      const token = typeof tokenData.token === "string" ? tokenData.token.trim() : "";
      if (!token) return roomUrl;
      const joined = attachDailyMeetingToken(roomUrl, token);
      return isValidWorkVideoLink(joined) ? joined : roomUrl;
    } catch {
      return roomUrl;
    }
  }

  return {
    async create(req: VideoMeetingDispatchRequest): Promise<VideoMeetingDispatchResult> {
      if (checkWorkCommsTextBaseline(req.title).length > 0) {
        return { ok: false, error: "leak_guard_blocked" };
      }
      const durationMinutes = req.durationMinutes ?? 30;
      const idempotencyKey = `work-video:${req.app}:${req.oppId}:${req.startAt}`;
      const startSec = Math.floor(req.startAt / 1000);
      const nbf = Math.max(0, startSec - 600);
      const exp = startSec + durationMinutes * 60 + 1800;
      const payload = dailyMode
        ? {
            name: dailyRoomName(req.oppId),
            privacy: "private",
            properties: {
              nbf,
              exp,
            },
          }
        : {
            title: req.title,
            startAt: req.startAt,
            durationMinutes,
            opportunityId: req.oppId,
            idempotencyKey,
          };
      try {
        const res = await fetchImpl(meetingsUrl, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            "idempotency-key": idempotencyKey,
            "user-agent": "thenetwork/1.0",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) {
          if (dailyMode && res.status === 400) {
            const errData = (await res.json().catch(() => ({}))) as Record<string, unknown>;
            const info = typeof errData.info === "string" ? errData.info : "";
            if (/already exists/i.test(info)) {
              const roomName = dailyRoomName(req.oppId);
              const upd = await fetchImpl(`${meetingsUrl}/${encodeURIComponent(roomName)}`, {
                method: "POST",
                redirect: "error",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${apiKey}`,
                  "user-agent": "thenetwork/1.0",
                },
                body: JSON.stringify({
                  privacy: "private",
                  properties: {
                    nbf,
                    exp,
                  },
                }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              });
              if (!upd.ok) return { ok: false, error: `http_${upd.status}` };
              const updData = (await upd.json().catch(() => ({}))) as Record<string, unknown>;
              const updUrl = typeof updData.url === "string" ? updData.url.trim() : "";
              if (!updUrl || !isValidWorkVideoLink(updUrl)) return { ok: false, error: "invalid_video_url" };
              const joinUrl = await withDailyMeetingToken(roomName, updUrl, nbf, exp);
              return { ok: true, id: roomName, url: joinUrl };
            }
          }
          return { ok: false, error: `http_${res.status}` };
        }
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (data.ok === false) {
          return { ok: false, error: typeof data.error === "string" ? data.error : "provider_rejected" };
        }
        const url = typeof data.url === "string"
          ? data.url.trim()
          : typeof data.joinUrl === "string"
            ? data.joinUrl.trim()
            : typeof data.join_url === "string"
              ? data.join_url.trim()
              : "";
        if (!url || !isValidWorkVideoLink(url)) return { ok: false, error: "invalid_video_url" };
        const id = dailyMode && typeof data.name === "string"
          ? data.name
          : typeof data.id === "string"
            ? data.id
            : typeof data.name === "string"
              ? data.name
              : undefined;
        const joinUrl = dailyMode ? await withDailyMeetingToken(id ?? dailyRoomName(req.oppId), url, nbf, exp) : url;
        return { ok: true, ...(id ? { id } : {}), url: joinUrl };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "network_error" };
      }
    },
    async update(req: VideoMeetingUpdateRequest): Promise<VideoMeetingDispatchResult> {
      if (checkWorkCommsTextBaseline(req.title).length > 0) {
        return { ok: false, error: "leak_guard_blocked" };
      }
      const durationMinutes = req.durationMinutes ?? 30;
      const endpoint = req.meetingId
        ? `${meetingsUrl}/${encodeURIComponent(req.meetingId)}`
        : meetingsUrl;
      const method = req.meetingId ? (dailyMode ? "POST" : "PATCH") : "POST";
      const idempotencyKey = `work-video-update:${req.oppId}:${req.startAt}${req.changeRef ? `:${req.changeRef}` : ""}`;
      const startSec = Math.floor(req.startAt / 1000);
      const nbf = Math.max(0, startSec - 600);
      const exp = startSec + durationMinutes * 60 + 1800;
      const payload = dailyMode
        ? {
            properties: {
              nbf,
              exp,
            },
          }
        : {
            title: req.title,
            startAt: req.startAt,
            durationMinutes,
            opportunityId: req.oppId,
          };
      try {
        const res = await fetchImpl(endpoint, {
          method,
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            "idempotency-key": idempotencyKey,
            "user-agent": "thenetwork/1.0",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) return {
          ok: false, error: `http_${res.status}`,
          ...(res.status >= 500 || [408, 409, 429].includes(res.status) ? { uncertain: true } : {}),
        };
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (data.ok === false) {
          return { ok: false, error: typeof data.error === "string" ? data.error : "provider_rejected" };
        }
        const url = typeof data.url === "string"
          ? data.url.trim()
          : typeof data.joinUrl === "string"
            ? data.joinUrl.trim()
            : typeof data.join_url === "string"
              ? data.join_url.trim()
              : "";
        if (!url || !isValidWorkVideoLink(url)) return { ok: false, uncertain: true, error: "invalid_video_url" };
        const id = dailyMode && typeof data.name === "string"
          ? data.name
          : typeof data.id === "string"
            ? data.id
            : typeof data.name === "string"
              ? data.name
              : req.meetingId;
        const joinUrl = dailyMode ? await withDailyMeetingToken(id ?? dailyRoomName(req.oppId), url, nbf, exp) : url;
        return { ok: true, ...(id ? { id } : {}), url: joinUrl };
      } catch (err) {
        return { ok: false, uncertain: true, error: err instanceof Error ? err.message : "network_error" };
      }
    },
  };
}

export type WorkEmailWebhookKind =
  | "hard_bounce"
  | "soft_bounce"
  | "ooo"
  | "underage"
  | "stop"
  | "reply";

export interface WorkEmailWebhookEvent extends WorkEmailBounceEvent {
  readonly kind: WorkEmailWebhookKind;
  readonly text?: string;
}

const WORK_OOO_RE =
  /\b(?:out\s+of\s+(?:the\s+)?office|automatic\s+reply|auto[\s-]*reply|on\s+(?:pto|vacation|leave)|away\s+from\s+(?:the\s+)?office)\b/i;
const WORK_MINOR_RE =
  /\b(?:i(?:'m|\s+am)\s+(?:1[0-7]|[5-9])\b|(?:1[0-7])\s*(?:yo|y\/o|years?\s+old)|in\s+high\s+school|high\s+school\s+(?:student|freshman|sophomore|junior|senior)|under\s+18)\b/i;
const WORK_STOP_RE =
  /\b(?:do\s+not\s+(?:contact|email)|remove\s+me|leave\s+me\s+alone)\b/i;
const WORK_SOFT_BOUNCE_RE =
  /\b(?:soft[\s_-]*bounce|transient|temporary|deferred|delivery\s+incomplete|mailbox\s+full|4\.\d+\.\d+)\b/i;

export function parseWorkEmailWebhookEvent(payload: unknown): WorkEmailWebhookEvent | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const obj = payload as Record<string, unknown>;
  const rawType = typeof obj.type === "string"
    ? obj.type.trim().toLowerCase()
    : typeof obj.event === "string"
      ? obj.event.trim().toLowerCase()
      : "";
  const data = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
    ? (obj.data as Record<string, unknown>)
    : obj;
  const headers = data.headers && typeof data.headers === "object" && !Array.isArray(data.headers)
    ? (data.headers as Record<string, unknown>)
    : {};
  const autoSubmitted = typeof headers["auto-submitted"] === "string"
    ? headers["auto-submitted"].trim().toLowerCase()
    : typeof headers["Auto-Submitted"] === "string"
      ? headers["Auto-Submitted"].trim().toLowerCase()
      : "";
  const subject = typeof data.subject === "string" ? data.subject : typeof obj.subject === "string" ? obj.subject : "";
  const rawText = [data.text, data.body, data.snippet, obj.text, obj.body]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
  const text = rawText && stripQuotedInboundText(rawText);
  const bounceObj = data.bounce && typeof data.bounce === "object" && !Array.isArray(data.bounce)
    ? (data.bounce as Record<string, unknown>)
    : undefined;
  const bounceMessage = typeof bounceObj?.message === "string" ? bounceObj.message.trim() : undefined;
  const bounceSubType = typeof bounceObj?.subType === "string"
    ? bounceObj.subType.trim()
    : typeof bounceObj?.sub_type === "string"
      ? bounceObj.sub_type.trim()
      : undefined;
  const bounceType = typeof bounceObj?.type === "string"
    ? bounceObj.type.trim().toLowerCase()
    : typeof data.bounce_type === "string"
      ? data.bounce_type.trim().toLowerCase()
      : typeof data.bounceType === "string"
        ? data.bounceType.trim().toLowerCase()
        : typeof obj.bounce_type === "string"
          ? obj.bounce_type.trim().toLowerCase()
          : "";
  const dsnCode = typeof data.dsn_code === "string"
    ? data.dsn_code.trim()
    : typeof data.dsnCode === "string"
      ? data.dsnCode.trim()
      : "";
  const combined = `${subject}\n${text ?? ""}`.trim();

  const tagValues = (names: readonly string[]): unknown[] => {
    const tags = data.tags;
    if (Array.isArray(tags)) return tags.filter(entry => entry && names.includes(entry.name)).map(entry => entry.value);
    return tags && typeof tags === "object" ? names.map(name => (tags as Record<string, unknown>)[name]) : [];
  };
  const identifier = (values: unknown[]): string | false | undefined => {
    let result: string | undefined;
    for (const value of values) {
      if (value === undefined) continue;
      if (typeof value !== "string" || !value.trim() || (result && result !== value.trim())) return false;
      result = value.trim();
    }
    return result;
  };
  const app = identifier([data.app, obj.app, ...tagValues(["app"])]);
  const emailId = identifier([
    data.emailId, obj.emailId, data.original_email_id, obj.original_email_id,
    ...(rawType === "email.received" ? [] : [data.email_id, obj.email_id]),
  ]);
  const exactId = identifier([data.opportunityId, data.opportunity_id, data.oppId, obj.opportunityId, obj.opportunity_id, obj.oppId]);
  const tagId = identifier(tagValues(["opportunity_id", "opportunityId", "oppId"]));
  if (app === false || emailId === false || exactId === false || tagId === false) return undefined;
  if (exactId && tagId && tagId !== exactId && tagId !== workEmailTagValue(exactId)) return undefined;
  const oppId = exactId ?? tagId;
  const isDeliveryOrFeedbackEvent =
    rawType === "email.bounced" ||
    rawType === "email.soft_bounced" ||
    rawType === "email.delivery_delayed" ||
    rawType === "email.deferred" ||
    rawType === "email.complained" ||
    rawType === "email.unsubscribed" ||
    rawType === "bounce" ||
    rawType === "bounced" ||
    rawType === "soft_bounce" ||
    rawType.includes("delivery_delayed") ||
    obj.bounced === true ||
    Boolean(bounceObj);
  const inbound = ["email.replied", "email.received", "reply", "email.ooo", "ooo", "stop"].includes(rawType)
    || (!rawType && !!text);
  if (!isDeliveryOrFeedbackEvent && !inbound) return undefined;
  const recipients = [data.to ?? obj.to, data.cc ?? obj.cc].flat().filter(value => value !== undefined);
  const address = isDeliveryOrFeedbackEvent
    ? data.email ?? data.recipient ?? obj.email ?? obj.recipient ?? (recipients.length === 1 ? recipients[0] : undefined)
    : data.from ?? obj.from ?? data.email ?? obj.email;
  const email = singleEmailMailbox(address);
  if (address !== undefined && !email) return undefined;
  const messageId = [
    data.messageId,
    data.message_id,
    data.id,
    obj.messageId,
    obj.message_id,
    rawType === "email.received" ? data.email_id : undefined,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
  const reason = [
    data.reason,
    bounceMessage,
    bounceSubType,
    obj.reason,
    rawType || undefined,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();

  const meta = {
    ...(app ? { app } : {}),
    ...(emailId ? { emailId } : {}),
    ...(oppId ? { oppId } : {}),
    ...(email ? { email } : {}),
    ...(messageId ? { messageId } : {}),
    ...(reason ? { reason } : {}),
    ...(text ? { text } : {}),
  };

  if (combined && WORK_MINOR_RE.test(combined)) {
    return { kind: "underage", ...meta };
  }
  const isSoftBounce =
    rawType === "email.soft_bounced" ||
    rawType === "email.delivery_delayed" ||
    rawType.includes("delivery_delayed") ||
    rawType === "soft_bounce" ||
    rawType === "email.deferred" ||
    bounceType === "soft" ||
    bounceType === "transient" ||
    /^4\.\d+\.\d+$/.test(dsnCode) ||
    ((rawType.includes("bounce") || Boolean(bounceObj)) &&
      WORK_SOFT_BOUNCE_RE.test(`${bounceSubType ?? ""} ${bounceMessage ?? ""} ${reason ?? ""} ${combined}`));
  if (isSoftBounce) {
    return { kind: "soft_bounce", ...meta };
  }
  const isHardBounce =
    rawType === "email.bounced" ||
    rawType === "bounce" ||
    rawType === "bounced" ||
    obj.bounced === true;
  if (isHardBounce) {
    if (!oppId && !email && !emailId) return undefined;
    return { kind: "hard_bounce", ...meta };
  }
  if (
    rawType === "email.ooo" ||
    rawType === "ooo" ||
    (autoSubmitted && autoSubmitted !== "no") ||
    WORK_OOO_RE.test(combined)
  ) {
    return { kind: "ooo", ...meta };
  }
  if (
    rawType === "email.complained" ||
    rawType === "email.unsubscribed" ||
    rawType === "stop" ||
    (text && (isGlobalOptOutText(text) || clauseRefusalStops(text, value => WORK_STOP_RE.test(value))))
  ) {
    return { kind: "stop", ...meta };
  }
  if (inbound) {
    return { kind: "reply", ...meta };
  }
  return undefined;
}
