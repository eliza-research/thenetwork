import { jsonResponse, parseJsonBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export const DEFAULT_WORK_EMAIL_API_KEY = "sim-work-email-api-key";
export const DEFAULT_VIDEO_MEETING_API_KEY = "sim-video-meeting-api-key";

export interface WorkEmailRecord {
  id: string;
  to: string[];
  cc: string[];
  from: string;
  subject: string;
  text?: string;
  html?: string;
  oppId?: string;
  app?: string;
  idempotencyKey?: string;
  status: "sent" | "bounced";
  createdAtMs: number;
  bouncedAtMs?: number;
  bounceReason?: string;
}

export interface VideoMeetingRecord {
  id: string;
  title: string;
  oppId?: string;
  app?: string;
  startAtMs: number;
  durationMinutes: number;
  participants: string[];
  timezone?: string;
  joinUrl: string;
  hostUrl: string;
  status: "scheduled" | "rescheduled" | "cancelled";
  idempotencyKey?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WorkCommsTwinState {
  seq: number;
  workEmailApiKey: string;
  videoMeetingApiKey: string;
  emails: WorkEmailRecord[];
  emailsById: Map<string, WorkEmailRecord>;
  emailsByIdempotency: Map<string, WorkEmailRecord>;
  bouncedRecipients: Set<string>;
  meetings: Map<string, VideoMeetingRecord>;
  meetingsByIdempotency: Map<string, VideoMeetingRecord>;
}

const workCommsStates = new WeakMap<MockSessionState, WorkCommsTwinState>();

export function getWorkCommsTwinState(state: MockSessionState): WorkCommsTwinState {
  let st = workCommsStates.get(state);
  if (!st) {
    st = {
      seq: 1,
      workEmailApiKey: DEFAULT_WORK_EMAIL_API_KEY,
      videoMeetingApiKey: DEFAULT_VIDEO_MEETING_API_KEY,
      emails: [],
      emailsById: new Map(),
      emailsByIdempotency: new Map(),
      bouncedRecipients: new Set(),
      meetings: new Map(),
      meetingsByIdempotency: new Map(),
    };
    workCommsStates.set(state, st);
  }
  return st;
}

export function markWorkEmailRecipientBounced(state: MockSessionState, email: string): void {
  const norm = email.trim().toLowerCase();
  if (norm) getWorkCommsTwinState(state).bouncedRecipients.add(norm);
}

export function summarizeWorkCommsState(state: MockSessionState): Record<string, unknown> {
  const st = getWorkCommsTwinState(state);
  return {
    emails: st.emails.length,
    bouncedRecipients: [...st.bouncedRecipients],
    meetings: st.meetings.size,
  };
}

function normalizeEmailList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function formatMeetingPayload(record: VideoMeetingRecord): Record<string, unknown> {
  return {
    ok: true,
    ...record,
    meetingId: record.id,
    url: record.joinUrl,
    join_url: record.joinUrl,
    topic: record.title,
    startAt: record.startAtMs,
    startTime: new Date(record.startAtMs).toISOString(),
  };
}

function isAuthorized(authHeader: string, expectedKey: string): boolean {
  if (!authHeader.startsWith("Bearer ")) return false;
  const token = authHeader.slice("Bearer ".length).trim();
  return token.length > 0 && token === expectedKey;
}

export async function handleWorkCommsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const rawPath = url.pathname.replace(/\/+$/, "") || "/";
  const pathname = rawPath.startsWith("/work-comms")
    ? (rawPath.slice("/work-comms".length) || "/")
    : rawPath;
  const st = getWorkCommsTwinState(ctx.state);
  const auth = req.headers.get("authorization") ?? "";
  const nowMs = ctx.registry.clock.now();

  if (pathname.startsWith("/work-email") || pathname === "/emails") {
    if (!isAuthorized(auth, st.workEmailApiKey)) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "unauthorized" }, 401),
      };
    }

    if (req.method === "POST" && (pathname === "/work-email/send" || pathname === "/emails")) {
      const body = await parseJsonBody(req);
      if (!body) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
        };
      }

      const toList = [
        ...normalizeEmailList(body.to),
        ...normalizeEmailList(body.recipients),
        ...(typeof body.candidateEmail === "string" && body.candidateEmail.trim() ? [body.candidateEmail.trim()] : []),
        ...(typeof body.managerEmail === "string" && body.managerEmail.trim() ? [body.managerEmail.trim()] : []),
      ];
      const dedupedTo = [...new Set(toList)];
      const ccList = normalizeEmailList(body.cc);
      const subject = typeof body.subject === "string" ? body.subject.trim() : "";
      if (dedupedTo.length === 0 || !subject) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "missing_to_or_subject" }, 400),
        };
      }

      const idempotencyKey =
        req.headers.get("idempotency-key")?.trim() ||
        (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined);
      if (idempotencyKey) {
        const prev = st.emailsByIdempotency.get(idempotencyKey);
        if (prev) {
          return {
            service: "work_comms",
            response: jsonResponse({
              ok: prev.status === "sent",
              delivered: prev.status === "sent",
              id: prev.id,
              messageId: prev.id,
              status: prev.status,
              to: prev.to,
              subject: prev.subject,
              sentAt: prev.createdAtMs,
              sentAtIso: new Date(prev.createdAtMs).toISOString(),
              bounced: prev.status === "bounced",
              ...(prev.bounceReason ? { bounceReason: prev.bounceReason } : {}),
            }),
            responseSummary: { id: prev.id, idempotentReplay: true, status: prev.status },
          };
        }
      }

      const id = `wem_${st.seq++}`;
      const bounced =
        body.simulateBounce === true ||
        dedupedTo.some((addr) => st.bouncedRecipients.has(addr.toLowerCase()));
      const record: WorkEmailRecord = {
        id,
        to: dedupedTo,
        cc: ccList,
        from: typeof body.from === "string" && body.from.trim() ? body.from.trim() : "intros@peon.biz",
        subject,
        ...(typeof body.text === "string" ? { text: body.text } : {}),
        ...(typeof body.html === "string" ? { html: body.html } : {}),
        ...(typeof body.oppId === "string"
          ? { oppId: body.oppId }
          : typeof body.opportunityId === "string"
            ? { oppId: body.opportunityId }
            : {}),
        ...(typeof body.app === "string" ? { app: body.app } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        status: bounced ? "bounced" : "sent",
        createdAtMs: nowMs,
        ...(bounced
          ? {
              bouncedAtMs: nowMs,
              bounceReason: typeof body.bounceReason === "string" ? body.bounceReason : "hard_bounce",
            }
          : {}),
      };
      st.emails.push(record);
      st.emailsById.set(id, record);
      if (idempotencyKey) st.emailsByIdempotency.set(idempotencyKey, record);

      return {
        service: "work_comms",
        response: jsonResponse({
          ok: !bounced,
          delivered: !bounced,
          id,
          messageId: id,
          status: record.status,
          to: record.to,
          subject: record.subject,
          sentAt: nowMs,
          sentAtIso: new Date(nowMs).toISOString(),
          bounced,
          ...(record.bounceReason ? { bounceReason: record.bounceReason } : {}),
        }),
        responseSummary: { id, status: record.status },
      };
    }

    if (req.method === "POST" && pathname === "/work-email/bounce") {
      const body = await parseJsonBody(req);
      if (!body) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
        };
      }
      const id =
        typeof body.id === "string"
          ? body.id
          : typeof body.messageId === "string"
            ? body.messageId
            : undefined;
      const email =
        typeof body.email === "string"
          ? body.email.trim().toLowerCase()
          : typeof body.to === "string"
            ? body.to.trim().toLowerCase()
            : undefined;
      const reason =
        typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "hard_bounce";
      let bouncedCount = 0;

      if (id) {
        const rec = st.emailsById.get(id);
        if (!rec) {
          return {
            service: "work_comms",
            response: jsonResponse({ ok: false, error: "not_found" }, 404),
          };
        }
        rec.status = "bounced";
        rec.bouncedAtMs = nowMs;
        rec.bounceReason = reason;
        bouncedCount = 1;
      }
      if (email) {
        st.bouncedRecipients.add(email);
        if (!id) {
          for (const rec of st.emails) {
            if (rec.to.some((addr) => addr.toLowerCase() === email)) {
              rec.status = "bounced";
              rec.bouncedAtMs = nowMs;
              rec.bounceReason = reason;
              bouncedCount += 1;
            }
          }
        }
      }
      if (!id && !email) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "missing_id_or_email" }, 400),
        };
      }

      return {
        service: "work_comms",
        response: jsonResponse({
          ok: true,
          bouncedCount,
          event: {
            type: "email.bounced",
            ...(id ? { id } : {}),
            ...(email ? { email } : {}),
            reason,
            timestampMs: nowMs,
          },
        }),
        responseSummary: { bouncedCount },
      };
    }

    if (req.method === "GET" && pathname === "/work-email/sent") {
      const filterTo = url.searchParams.get("to")?.trim().toLowerCase();
      const filterStatus = url.searchParams.get("status")?.trim();
      const filterOppId = url.searchParams.get("oppId")?.trim() ?? url.searchParams.get("introId")?.trim();
      const filtered = st.emails.filter((rec) => {
        if (filterTo && !rec.to.some((addr) => addr.toLowerCase() === filterTo)) return false;
        if (filterStatus && rec.status !== filterStatus) return false;
        if (filterOppId && rec.oppId !== filterOppId) return false;
        return true;
      });
      return {
        service: "work_comms",
        response: jsonResponse({ ok: true, emails: filtered }),
        responseSummary: { count: filtered.length },
      };
    }

    return {
      service: "work_comms",
      response: jsonResponse({ ok: false, error: `Unknown work-email path: ${req.method} ${pathname}` }, 404),
    };
  }

  if (pathname.startsWith("/video")) {
    if (!isAuthorized(auth, st.videoMeetingApiKey)) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "unauthorized" }, 401),
      };
    }

    const videoSubpath = pathname.replace(/^\/video(?:\/v1)?/, "") || "/";

    if (req.method === "POST" && (videoSubpath === "/meetings" || videoSubpath === "/rooms")) {
      const body = await parseJsonBody(req);
      if (!body) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
        };
      }

      const idempotencyKey =
        req.headers.get("idempotency-key")?.trim() ||
        (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined);
      if (idempotencyKey) {
        const prev = st.meetingsByIdempotency.get(idempotencyKey);
        if (prev) {
          return {
            service: "work_comms",
            response: jsonResponse(formatMeetingPayload(prev), 200),
            responseSummary: { id: prev.id, idempotentReplay: true },
          };
        }
      }

      const id = `vmt_${st.seq++}`;
      const title =
        (typeof body.title === "string" && body.title.trim()) ||
        (typeof body.topic === "string" && body.topic.trim()) ||
        (typeof body.name === "string" && body.name.trim()) ||
        "Work Introduction";
      const startAtMs =
        typeof body.startAt === "number" && Number.isFinite(body.startAt)
          ? body.startAt
          : typeof body.startAtMs === "number" && Number.isFinite(body.startAtMs)
            ? body.startAtMs
            : typeof body.startTime === "string" && Number.isFinite(Date.parse(body.startTime))
              ? Date.parse(body.startTime)
              : nowMs + 3_600_000;
      const durationMinutes =
        typeof body.durationMinutes === "number" && body.durationMinutes > 0
          ? body.durationMinutes
          : 30;
      const participants = Array.isArray(body.participants)
        ? body.participants.filter((p): p is string => typeof p === "string")
        : [
            ...(typeof body.candidateId === "string" ? [body.candidateId] : []),
            ...(typeof body.managerId === "string" ? [body.managerId] : []),
          ];
      const joinUrl = `https://meet.ntwrk.party/room/${id}`;
      const hostUrl = `https://meet.ntwrk.party/host/${id}`;
      const record: VideoMeetingRecord = {
        id,
        title,
        ...(typeof body.oppId === "string"
          ? { oppId: body.oppId }
          : typeof body.opportunityId === "string"
            ? { oppId: body.opportunityId }
            : {}),
        ...(typeof body.app === "string" ? { app: body.app } : {}),
        startAtMs,
        durationMinutes,
        participants,
        ...(typeof body.timezone === "string" ? { timezone: body.timezone } : {}),
        joinUrl,
        hostUrl,
        status: "scheduled",
        ...(idempotencyKey ? { idempotencyKey } : {}),
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      st.meetings.set(id, record);
      if (idempotencyKey) st.meetingsByIdempotency.set(idempotencyKey, record);

      return {
        service: "work_comms",
        response: jsonResponse(formatMeetingPayload(record), 201),
        responseSummary: { id, status: record.status },
      };
    }

    if (req.method === "GET" && (videoSubpath === "/meetings" || videoSubpath === "/rooms")) {
      const filterStatus = url.searchParams.get("status")?.trim();
      const filterOppId = url.searchParams.get("oppId")?.trim();
      const meetings = [...st.meetings.values()].filter((m) => {
        if (filterStatus && m.status !== filterStatus) return false;
        if (filterOppId && m.oppId !== filterOppId) return false;
        return true;
      });
      return {
        service: "work_comms",
        response: jsonResponse({ ok: true, meetings }),
        responseSummary: { count: meetings.length },
      };
    }

    const meetingMatch = /^\/(?:meetings|rooms)\/([^/]+)$/.exec(videoSubpath);
    if (meetingMatch) {
      const meetingId = decodeURIComponent(meetingMatch[1]!);
      const existing = st.meetings.get(meetingId);
      if (!existing) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "meeting_not_found" }, 404),
        };
      }

      if (req.method === "GET") {
        return {
          service: "work_comms",
          response: jsonResponse(formatMeetingPayload(existing)),
          responseSummary: { id: existing.id },
        };
      }

      if (req.method === "PATCH") {
        const body = await parseJsonBody(req);
        if (!body) {
          return {
            service: "work_comms",
            response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
          };
        }
        if (typeof body.title === "string" && body.title.trim()) existing.title = body.title.trim();
        if (typeof body.topic === "string" && body.topic.trim()) existing.title = body.topic.trim();
        if (typeof body.startAt === "number" && Number.isFinite(body.startAt)) existing.startAtMs = body.startAt;
        else if (typeof body.startAtMs === "number" && Number.isFinite(body.startAtMs)) existing.startAtMs = body.startAtMs;
        else if (typeof body.startTime === "string" && Number.isFinite(Date.parse(body.startTime))) {
          existing.startAtMs = Date.parse(body.startTime);
        }
        if (typeof body.durationMinutes === "number" && body.durationMinutes > 0) {
          existing.durationMinutes = body.durationMinutes;
        }
        if (Array.isArray(body.participants)) {
          existing.participants = body.participants.filter((p): p is string => typeof p === "string");
        }
        if (body.status === "scheduled" || body.status === "rescheduled" || body.status === "cancelled") {
          existing.status = body.status;
        } else if (body.startAt !== undefined || body.startAtMs !== undefined || body.startTime !== undefined) {
          existing.status = "rescheduled";
        }
        existing.updatedAtMs = nowMs;
        return {
          service: "work_comms",
          response: jsonResponse(formatMeetingPayload(existing)),
          responseSummary: { id: existing.id, status: existing.status },
        };
      }

      if (req.method === "DELETE") {
        existing.status = "cancelled";
        existing.updatedAtMs = nowMs;
        return {
          service: "work_comms",
          response: jsonResponse(formatMeetingPayload(existing)),
          responseSummary: { id: existing.id, status: existing.status },
        };
      }
    }

    return {
      service: "work_comms",
      response: jsonResponse({ ok: false, error: `Unknown video path: ${req.method} ${pathname}` }, 404),
    };
  }

  return null;
}
