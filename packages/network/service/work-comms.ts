import { createHmac, timingSafeEqual } from "node:crypto";
import {
  resolveDevLoopbackUrl,
  resolvePublicHttpsUrl,
  type AppId,
  type Clock,
  type DevLoopbackEnv,
  type MemberId,
} from "@thenetwork/core";
import { isValidWorkVideoLink } from "../src/network.ts";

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

export interface VideoMeetingUpdateRequest {
  readonly oppId: string;
  readonly meetingId?: string;
  readonly startAt: number;
  readonly durationMinutes?: number;
  readonly title: string;
}

export interface VideoMeetingDispatchResult {
  readonly ok: boolean;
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

function videoMeetingsEndpoint(base: string): string {
  const clean = trimTrailingSlash(base);
  if (clean.endsWith("/meetings")) return clean;
  return `${clean}/meetings`;
}

export function workEmailTransportFromEnv(
  env: DevLoopbackEnv & Record<string, string | undefined>,
  clock: Clock,
  fetchImpl: typeof fetch = fetch,
): WorkEmailTransport | undefined {
  const apiKey = env.WORK_EMAIL_API_KEY?.trim() || env.RESEND_API_KEY?.trim();
  const rawUrl = env.WORK_EMAIL_API_URL?.trim();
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
  const from = env.WORK_EMAIL_FROM?.trim() || DEFAULT_WORK_EMAIL_FROM;
  return {
    async send(req: WorkEmailDispatchRequest): Promise<WorkEmailDispatchResult> {
      const bodyText = req.text?.trim()
        || `Hi both — connecting you on ${req.subject}. Reply all on this thread to coordinate next steps.`;
      const recipients = req.candidateEmail.toLowerCase() === req.managerEmail.toLowerCase()
        ? [req.candidateEmail]
        : [req.candidateEmail, req.managerEmail];
      const payload = {
        from,
        to: recipients,
        subject: req.subject,
        text: bodyText,
        opportunityId: req.oppId,
        idempotencyKey: `work-email:${req.app}:${req.oppId}`,
      };
      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            "idempotency-key": payload.idempotencyKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) return { ok: false, error: `http_${res.status}` };
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (data.ok === false) {
          return { ok: false, error: typeof data.error === "string" ? data.error : "provider_rejected" };
        }
        const id = typeof data.id === "string"
          ? data.id
          : typeof data.messageId === "string"
            ? data.messageId
            : undefined;
        const sentAt = typeof data.sentAt === "number" && Number.isFinite(data.sentAt)
          ? data.sentAt
          : clock.now();
        return { ok: true, ...(id ? { id } : {}), sentAt };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "network_error" };
      }
    },
  };
}

export function videoMeetingTransportFromEnv(
  env: DevLoopbackEnv & Record<string, string | undefined>,
  _clock: Clock,
  fetchImpl: typeof fetch = fetch,
): VideoMeetingTransport | undefined {
  const apiKey = env.VIDEO_MEETING_API_KEY?.trim();
  if (!apiKey) return undefined;
  const rawUrl = env.VIDEO_MEETING_API_URL?.trim() || DEFAULT_VIDEO_URL;
  const validated = resolvePublicHttpsUrl(rawUrl, { allowDevLoopback: true, env });
  if (!validated) return undefined;
  const meetingsUrl = videoMeetingsEndpoint(resolveDevLoopbackUrl(validated, validated, env));
  return {
    async create(req: VideoMeetingDispatchRequest): Promise<VideoMeetingDispatchResult> {
      const payload = {
        title: req.title,
        startAt: req.startAt,
        durationMinutes: req.durationMinutes ?? 30,
        opportunityId: req.oppId,
        idempotencyKey: `work-video:${req.app}:${req.oppId}:${req.startAt}`,
      };
      try {
        const res = await fetchImpl(meetingsUrl, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            "idempotency-key": payload.idempotencyKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) return { ok: false, error: `http_${res.status}` };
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
        const id = typeof data.id === "string" ? data.id : undefined;
        return { ok: true, ...(id ? { id } : {}), url };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "network_error" };
      }
    },
    async update(req: VideoMeetingUpdateRequest): Promise<VideoMeetingDispatchResult> {
      const endpoint = req.meetingId
        ? `${meetingsUrl}/${encodeURIComponent(req.meetingId)}`
        : meetingsUrl;
      const method = req.meetingId ? "PATCH" : "POST";
      const payload = {
        title: req.title,
        startAt: req.startAt,
        durationMinutes: req.durationMinutes ?? 30,
        opportunityId: req.oppId,
      };
      try {
        const res = await fetchImpl(endpoint, {
          method,
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) return { ok: false, error: `http_${res.status}` };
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
        const id = typeof data.id === "string" ? data.id : req.meetingId;
        return { ok: true, ...(id ? { id } : {}), url };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "network_error" };
      }
    },
  };
}

export function parseWorkEmailBounceWebhook(payload: unknown): WorkEmailBounceEvent | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const obj = payload as Record<string, unknown>;
  const rawType = typeof obj.type === "string"
    ? obj.type.trim().toLowerCase()
    : typeof obj.event === "string"
      ? obj.event.trim().toLowerCase()
      : "";
  const isBounce = rawType === "email.bounced"
    || rawType === "email.complained"
    || rawType === "bounce"
    || rawType === "bounced"
    || obj.bounced === true;
  if (!isBounce) return undefined;
  const data = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
    ? (obj.data as Record<string, unknown>)
    : obj;
  const tags = data.tags && typeof data.tags === "object" && !Array.isArray(data.tags)
    ? (data.tags as Record<string, unknown>)
    : undefined;
  const oppId = [
    data.opportunityId,
    data.oppId,
    obj.opportunityId,
    obj.oppId,
    tags?.opportunityId,
    tags?.oppId,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
  const toList = Array.isArray(data.to) ? data.to : Array.isArray(obj.to) ? obj.to : [];
  const firstTo = toList.find((v): v is string => typeof v === "string" && v.includes("@"));
  const email = [
    data.email,
    data.recipient,
    obj.email,
    obj.recipient,
    firstTo,
  ].find((v): v is string => typeof v === "string" && v.includes("@"))?.trim().toLowerCase();
  const messageId = [
    data.email_id,
    data.messageId,
    data.id,
    obj.messageId,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
  const reason = [
    data.reason,
    obj.reason,
    rawType || undefined,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
  if (!oppId && !email && !messageId) return undefined;
  return {
    ...(oppId ? { oppId } : {}),
    ...(email ? { email } : {}),
    ...(messageId ? { messageId } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function verifySvixWebhookSignature(
  secret: string,
  rawBody: string,
  headers: {
    svixId: string | null;
    svixTimestamp: string | null;
    svixSignature: string | null;
  },
  nowMs: number,
  toleranceSeconds = 300,
): boolean {
  const svixId = headers.svixId?.trim() ?? "";
  const svixTimestamp = headers.svixTimestamp?.trim() ?? "";
  const svixSignature = headers.svixSignature?.trim() ?? "";
  if (!svixId || !svixTimestamp || !svixSignature || !/^\d+$/.test(svixTimestamp)) return false;
  const tsSeconds = Number.parseInt(svixTimestamp, 10);
  if (!Number.isFinite(tsSeconds)) return false;
  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - tsSeconds) > toleranceSeconds) return false;
  const trimmedSecret = secret.trim();
  if (!trimmedSecret) return false;
  const keyBytes = trimmedSecret.startsWith("whsec_")
    ? Buffer.from(trimmedSecret.slice(6), "base64")
    : Buffer.from(trimmedSecret, "utf8");
  if (keyBytes.length === 0) return false;
  const expected = createHmac("sha256", keyBytes)
    .update(`${svixId}.${svixTimestamp}.${rawBody}`)
    .digest("base64");
  const expectedBuf = Buffer.from(expected, "utf8");
  for (const part of svixSignature.split(/\s+/)) {
    const comma = part.indexOf(",");
    if (comma <= 0) continue;
    const version = part.slice(0, comma);
    const sig = part.slice(comma + 1);
    if (version !== "v1" || !sig) continue;
    const providedBuf = Buffer.from(sig, "utf8");
    if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}
