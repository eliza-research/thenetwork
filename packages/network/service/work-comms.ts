import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  LeakGuard,
  optOutPhrase,
  parseOptOut,
  publicAppId,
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

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const raw = await res.json().catch(() => ({}));
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function hasHeaderBreak(value: string): boolean {
  return /[\r\n\0]/.test(value);
}

function isPlausibleEmail(value: string): boolean {
  if (!value || hasHeaderBreak(value)) return false;
  const at = value.indexOf("@");
  return at > 0 && at === value.lastIndexOf("@") && at < value.length - 1;
}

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

function workDispatchApp({ app, oppId }: WorkEmailDispatchRequest | VideoMeetingDispatchRequest) {
  const original = publicAppId(app);
  return oppId.startsWith(`${original}.`) ? original : app;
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
  const raw = env.MOCK_SERVICES_URL?.trim();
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
  if (hasHeaderBreak(from)) return undefined;
  return {
    async send(req: WorkEmailDispatchRequest): Promise<WorkEmailDispatchResult> {
      const subject = req.subject.trim();
      if (!subject || hasHeaderBreak(subject)) {
        return { ok: false, error: "invalid_subject" };
      }
      const cand = req.candidateEmail.trim();
      const mgr = req.managerEmail.trim();
      if (!isPlausibleEmail(cand) || !isPlausibleEmail(mgr)) {
        return { ok: false, error: "invalid_email" };
      }
      const bodyText = req.text?.trim()
        || `Hi both — connecting you on ${subject}. Reply all on this thread to coordinate next steps.`;
      if (checkWorkCommsTextBaseline(`${subject}\n${bodyText}`).length > 0) {
        return { ok: false, error: "leak_guard_blocked" };
      }
      const sameRecipient = cand.toLowerCase() === mgr.toLowerCase();
      const app = workDispatchApp(req);
      const idempotencyKey = `work-email:${app}:${req.oppId}`;
      const payload = {
        from,
        to: [cand],
        ...(sameRecipient ? {} : { cc: [mgr] }),
        subject,
        text: bodyText,
        tags: [
          { name: "opportunity_id", value: workEmailTagValue(req.oppId) },
          { name: "app", value: app },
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
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { ok: false, error: `http_${res.status}` };
        }
        const data = await readJsonObject(res);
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
      const tokenData = await readJsonObject(tokenRes);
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
      if (!Number.isFinite(req.startAt) || req.startAt <= 0) {
        return { ok: false, error: "invalid_start_time" };
      }
      const durationMinutes =
        req.durationMinutes !== undefined && Number.isFinite(req.durationMinutes) && req.durationMinutes > 0
          ? req.durationMinutes
          : 30;
      const idempotencyKey = `work-video:${workDispatchApp(req)}:${req.oppId}:${req.startAt}`;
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
            const errData = await readJsonObject(res);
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
              if (!upd.ok) {
                await upd.body?.cancel().catch(() => {});
                return { ok: false, error: `http_${upd.status}` };
              }
              const updData = await readJsonObject(upd);
              const updUrl = typeof updData.url === "string" ? updData.url.trim() : "";
              if (!updUrl || !isValidWorkVideoLink(updUrl)) return { ok: false, error: "invalid_video_url" };
              const joinUrl = await withDailyMeetingToken(roomName, updUrl, nbf, exp);
              return { ok: true, id: roomName, url: joinUrl };
            }
          } else {
            await res.body?.cancel().catch(() => {});
          }
          return { ok: false, error: `http_${res.status}` };
        }
        const data = await readJsonObject(res);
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
      if (!Number.isFinite(req.startAt) || req.startAt <= 0) {
        return { ok: false, error: "invalid_start_time" };
      }
      const durationMinutes =
        req.durationMinutes !== undefined && Number.isFinite(req.durationMinutes) && req.durationMinutes > 0
          ? req.durationMinutes
          : 30;
      const endpoint = req.meetingId
        ? `${meetingsUrl}/${encodeURIComponent(req.meetingId)}`
        : meetingsUrl;
      const method = req.meetingId ? (dailyMode ? "POST" : "PATCH") : "POST";
      const idempotencyKey = `work-video-update:${req.oppId}:${req.startAt}`;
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
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { ok: false, error: `http_${res.status}` };
        }
        const data = await readJsonObject(res);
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
              : req.meetingId;
        const joinUrl = dailyMode ? await withDailyMeetingToken(id ?? dailyRoomName(req.oppId), url, nbf, exp) : url;
        return { ok: true, ...(id ? { id } : {}), url: joinUrl };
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
  const rawTags = data.tags;
  const tagsObj = rawTags && typeof rawTags === "object" && !Array.isArray(rawTags)
    ? (rawTags as Record<string, unknown>)
    : undefined;
  const tagFromArray = (names: readonly string[]): string | undefined => {
    if (!Array.isArray(rawTags)) return undefined;
    for (const entry of rawTags) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.name === "string" && names.includes(rec.name) && typeof rec.value === "string" && rec.value.trim()) {
        return rec.value.trim();
      }
    }
    return undefined;
  };
  const oppId = [
    data.opportunityId,
    data.opportunity_id,
    data.oppId,
    obj.opportunityId,
    obj.opportunity_id,
    obj.oppId,
    tagsObj?.opportunity_id,
    tagsObj?.opportunityId,
    tagsObj?.oppId,
    tagFromArray(["opportunity_id", "opportunityId", "oppId"]),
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
  const bounceObj = data.bounce && typeof data.bounce === "object" && !Array.isArray(data.bounce)
    ? (data.bounce as Record<string, unknown>)
    : undefined;
  const bounceMessage = typeof bounceObj?.message === "string" ? bounceObj.message.trim() : undefined;
  const bounceSubType = typeof bounceObj?.subType === "string"
    ? bounceObj.subType.trim()
    : typeof bounceObj?.sub_type === "string"
      ? bounceObj.sub_type.trim()
      : undefined;
  const reason = [
    data.reason,
    bounceMessage,
    bounceSubType,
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
const workEmailSentences = (text: string) =>
  text.split(/\r?\n/).filter(line => !/^\s*>/.test(line)).flatMap(line => line.split(/(?<=[.!?])\s+/));
const workEmailOptsOut = (text: string) =>
  parseOptOut(text).match !== "none" || workEmailSentences(text).some(sentence => optOutPhrase(sentence));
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
  const text = [data.text, data.body, data.snippet, obj.text, obj.body]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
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

  const rawTags = data.tags;
  const tagsObj = rawTags && typeof rawTags === "object" && !Array.isArray(rawTags)
    ? (rawTags as Record<string, unknown>)
    : undefined;
  const tagFromArray = (names: readonly string[]): string | undefined => {
    if (!Array.isArray(rawTags)) return undefined;
    for (const entry of rawTags) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.name === "string" && names.includes(rec.name) && typeof rec.value === "string" && rec.value.trim()) {
        return rec.value.trim();
      }
    }
    return undefined;
  };
  const oppId = [
    data.opportunityId,
    data.opportunity_id,
    data.oppId,
    obj.opportunityId,
    obj.opportunity_id,
    obj.oppId,
    tagsObj?.opportunity_id,
    tagsObj?.opportunityId,
    tagsObj?.oppId,
    tagFromArray(["opportunity_id", "opportunityId", "oppId"]),
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
  const toList = Array.isArray(data.to) ? data.to : Array.isArray(obj.to) ? obj.to : [];
  const firstTo = toList.find((v): v is string => typeof v === "string" && v.includes("@"));
  // On outbound delivery/bounce/complaint/unsubscribe webhooks (e.g. Resend email.bounced,
  // email.delivery_delayed, email.complained), `data.from` is our own sender address
  // ("intros@peon.biz") and the affected recipient is in `data.to[0]`. Never pick `from`.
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
  const emailCandidates = isDeliveryOrFeedbackEvent
    ? [data.email, data.recipient, obj.email, obj.recipient, firstTo]
    : [data.email, data.from, data.recipient, obj.email, obj.from, obj.recipient, firstTo];
  const email = emailCandidates
    .find((v): v is string => typeof v === "string" && v.includes("@"))
    ?.trim()
    .toLowerCase();
  const messageId = [
    data.email_id,
    data.messageId,
    data.id,
    obj.messageId,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
  const reason = [
    data.reason,
    bounceMessage,
    bounceSubType,
    obj.reason,
    rawType || undefined,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();

  const meta = {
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
    if (!oppId && !email && !messageId) return undefined;
    return { kind: "soft_bounce", ...meta };
  }
  const isHardBounce =
    rawType === "email.bounced" ||
    rawType === "bounce" ||
    rawType === "bounced" ||
    obj.bounced === true;
  if (isHardBounce) {
    if (!oppId && !email && !messageId) return undefined;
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
    (text !== undefined && workEmailOptsOut(text))
  ) {
    return { kind: "stop", ...meta };
  }
  if (rawType === "email.replied" || rawType === "reply" || Boolean(text)) {
    return { kind: "reply", ...meta };
  }
  return undefined;
}
