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

function isDailyVideoEndpoint(base: string): boolean {
  try {
    const parsed = new URL(base);
    return parsed.hostname.toLowerCase() === "api.daily.co" || trimTrailingSlash(parsed.pathname).endsWith("/rooms");
  } catch {
    return false;
  }
}

function videoMeetingsEndpoint(base: string): { url: string; daily: boolean } {
  const clean = trimTrailingSlash(base);
  const daily = isDailyVideoEndpoint(clean);
  if (daily) {
    return { url: clean.endsWith("/rooms") ? clean : `${clean}/rooms`, daily: true };
  }
  return { url: clean.endsWith("/meetings") ? clean : `${clean}/meetings`, daily: false };
}

function dailyRoomName(oppId: string, startAt: number): string {
  const slug = oppId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "intro";
  return `tn-${slug}-${Math.floor(startAt / 1000) % 1_000_000}`.slice(0, 41);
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
      const payload = {
        from,
        to: [req.candidateEmail, req.managerEmail],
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
  const rawUrl = env.VIDEO_MEETING_API_URL?.trim();
  if (!apiKey) return undefined;
  let baseUrl: string;
  if (rawUrl) {
    const validated = resolvePublicHttpsUrl(rawUrl, { allowDevLoopback: true, env });
    if (!validated) return undefined;
    baseUrl = resolveDevLoopbackUrl(validated, validated, env);
  } else {
    baseUrl = DEFAULT_VIDEO_URL;
  }
  const { url: meetingsUrl, daily } = videoMeetingsEndpoint(baseUrl);
  return {
    async create(req: VideoMeetingDispatchRequest): Promise<VideoMeetingDispatchResult> {
      const durationMinutes = req.durationMinutes ?? 30;
      const startSec = Math.floor(req.startAt / 1000);
      const idempotencyKey = `work-video:${req.app}:${req.oppId}:${req.startAt}`;
      const payload = daily
        ? {
            name: dailyRoomName(req.oppId, req.startAt),
            privacy: "private",
            properties: {
              nbf: Math.max(0, startSec - 900),
              exp: startSec + (durationMinutes + 60) * 60,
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
        const id = typeof data.id === "string"
          ? data.id
          : typeof data.name === "string"
            ? data.name
            : undefined;
        return { ok: true, ...(id ? { id } : {}), url };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "network_error" };
      }
    },
    async update(req: VideoMeetingUpdateRequest): Promise<VideoMeetingDispatchResult> {
      const durationMinutes = req.durationMinutes ?? 30;
      const startSec = Math.floor(req.startAt / 1000);
      const endpoint = req.meetingId
        ? `${meetingsUrl}/${encodeURIComponent(req.meetingId)}`
        : meetingsUrl;
      const method = daily ? "POST" : req.meetingId ? "PATCH" : "POST";
      const payload = daily
        ? {
            ...(!req.meetingId ? { name: dailyRoomName(req.oppId, req.startAt), privacy: "private" } : {}),
            properties: {
              nbf: Math.max(0, startSec - 900),
              exp: startSec + (durationMinutes + 60) * 60,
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
        const id = typeof data.id === "string"
          ? data.id
          : typeof data.name === "string"
            ? data.name
            : req.meetingId;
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
