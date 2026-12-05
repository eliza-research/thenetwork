import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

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

interface WorkCommsNamespaceState {
  seq: number;
  emails: WorkEmailRecord[];
  emailsById: Map<string, WorkEmailRecord>;
  emailsByIdempotency: Map<string, WorkEmailRecord>;
  bouncedRecipients: Set<string>;
  meetings: Map<string, VideoMeetingRecord>;
  meetingsByIdempotency: Map<string, VideoMeetingRecord>;
}

export interface WorkCommsTwinOptions {
  workEmailApiKey?: string;
  videoMeetingApiKey?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface WorkCommsTwin {
  readonly server: TwinServer;
  readonly origin: string;
  readonly workEmailApiUrl: string;
  readonly workEmailSendUrl: string;
  readonly workEmailApiKey: string;
  readonly videoMeetingApiUrl: string;
  readonly videoMeetingsUrl: string;
  readonly videoMeetingApiKey: string;
  readonly sentEmails: WorkEmailRecord[];
  readonly meetings: Map<string, VideoMeetingRecord>;
  emailsFor(namespace?: string): WorkEmailRecord[];
  meetingsFor(namespace?: string): VideoMeetingRecord[];
  markRecipientBounced(email: string, namespace?: string): void;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  reset(namespace?: string): void;
  stop(): Promise<void>;
}

function createEmptyState(): WorkCommsNamespaceState {
  return {
    seq: 1,
    emails: [],
    emailsById: new Map(),
    emailsByIdempotency: new Map(),
    bouncedRecipients: new Set(),
    meetings: new Map(),
    meetingsByIdempotency: new Map(),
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

function parseJsonBody(bodyText: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function createWorkCommsTwin(opts: WorkCommsTwinOptions = {}): Promise<WorkCommsTwin> {
  const clock = opts.clock ?? new SimClock();
  const workEmailApiKey = opts.workEmailApiKey ?? "work_email_twin_key";
  const videoMeetingApiKey = opts.videoMeetingApiKey ?? "video_meeting_twin_key";

  const states = new Map<string, WorkCommsNamespaceState>();
  const defaultState = createEmptyState();
  states.set("default", defaultState);

  const stateOf = (namespace?: string): WorkCommsNamespaceState => {
    const ns = namespace && namespace.trim() ? namespace.trim() : "default";
    let existing = states.get(ns);
    if (!existing) {
      existing = createEmptyState();
      states.set(ns, existing);
    }
    return existing;
  };

  const resetState = (namespace?: string): void => {
    if (!namespace) {
      states.clear();
      defaultState.seq = 1;
      defaultState.emails.length = 0;
      defaultState.emailsById.clear();
      defaultState.emailsByIdempotency.clear();
      defaultState.bouncedRecipients.clear();
      defaultState.meetings.clear();
      defaultState.meetingsByIdempotency.clear();
      states.set("default", defaultState);
      return;
    }
    if (namespace === "default") {
      defaultState.seq = 1;
      defaultState.emails.length = 0;
      defaultState.emailsById.clear();
      defaultState.emailsByIdempotency.clear();
      defaultState.bouncedRecipients.clear();
      defaultState.meetings.clear();
      defaultState.meetingsByIdempotency.clear();
      return;
    }
    states.delete(namespace);
  };

  let server!: TwinServer;
  server = await createTwinServer({
    service: "work-comms",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => resetState(ns),
    listNamespaces: () => states.keys(),
    getState: (ns) => {
      const st = stateOf(ns);
      return {
        service: "work-comms",
        namespace: ns ?? "default",
        emails: st.emails.length,
        bouncedRecipients: [...st.bouncedRecipients],
        meetings: st.meetings.size,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = stateOf(namespace);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const auth = req.headers.get("authorization") ?? "";

      if (pathname.startsWith("/work-email") || pathname === "/emails") {
        if (auth !== `Bearer ${workEmailApiKey}`) {
          return jsonResponse({ ok: false, error: "unauthorized" }, 401);
        }

        if (req.method === "POST" && (pathname === "/work-email/send" || pathname === "/emails")) {
          const body = parseJsonBody(bodyText);
          if (!body) return jsonResponse({ ok: false, error: "invalid_json" }, 400);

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
            return jsonResponse({ ok: false, error: "missing_to_or_subject" }, 400);
          }

          const idempotencyKey =
            req.headers.get("idempotency-key")?.trim() ||
            (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined);
          if (idempotencyKey) {
            const prev = st.emailsByIdempotency.get(idempotencyKey);
            if (prev) {
              return jsonResponse({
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
              });
            }
          }

          const nowMs = clock.now();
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
            ...(typeof body.oppId === "string" ? { oppId: body.oppId } : typeof body.opportunityId === "string" ? { oppId: body.opportunityId } : {}),
            ...(typeof body.app === "string" ? { app: body.app } : {}),
            ...(idempotencyKey ? { idempotencyKey } : {}),
            status: bounced ? "bounced" : "sent",
            createdAtMs: nowMs,
            ...(bounced ? { bouncedAtMs: nowMs, bounceReason: typeof body.bounceReason === "string" ? body.bounceReason : "hard_bounce" } : {}),
          };
          st.emails.push(record);
          st.emailsById.set(id, record);
          if (idempotencyKey) st.emailsByIdempotency.set(idempotencyKey, record);

          return jsonResponse({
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
          });
        }

        if (req.method === "POST" && pathname === "/work-email/bounce") {
          const body = parseJsonBody(bodyText);
          if (!body) return jsonResponse({ ok: false, error: "invalid_json" }, 400);
          const id = typeof body.id === "string" ? body.id : typeof body.messageId === "string" ? body.messageId : undefined;
          const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : typeof body.to === "string" ? body.to.trim().toLowerCase() : undefined;
          const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "hard_bounce";
          const nowMs = clock.now();
          let bouncedCount = 0;

          if (id) {
            const rec = st.emailsById.get(id);
            if (!rec) return jsonResponse({ ok: false, error: "not_found" }, 404);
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
            return jsonResponse({ ok: false, error: "missing_id_or_email" }, 400);
          }

          return jsonResponse({
            ok: true,
            bouncedCount,
            event: {
              type: "email.bounced",
              ...(id ? { id } : {}),
              ...(email ? { email } : {}),
              reason,
              timestampMs: nowMs,
            },
          });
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
          return jsonResponse({ ok: true, emails: filtered });
        }

        return jsonResponse({ ok: false, error: `Unknown work-email path: ${req.method} ${pathname}` }, 404);
      }

      if (pathname.startsWith("/video")) {
        if (auth !== `Bearer ${videoMeetingApiKey}`) {
          return jsonResponse({ ok: false, error: "unauthorized" }, 401);
        }

        if (req.method === "POST" && pathname === "/video/meetings") {
          const body = parseJsonBody(bodyText);
          if (!body) return jsonResponse({ ok: false, error: "invalid_json" }, 400);

          const idempotencyKey =
            req.headers.get("idempotency-key")?.trim() ||
            (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined);
          if (idempotencyKey) {
            const prev = st.meetingsByIdempotency.get(idempotencyKey);
            if (prev) {
              return jsonResponse({
                ok: true,
                ...prev,
                meetingId: prev.id,
                url: prev.joinUrl,
                join_url: prev.joinUrl,
                topic: prev.title,
                startAt: prev.startAtMs,
                startTime: new Date(prev.startAtMs).toISOString(),
              }, 200);
            }
          }

          const nowMs = clock.now();
          const id = `vmt_${st.seq++}`;
          const title =
            (typeof body.title === "string" && body.title.trim()) ||
            (typeof body.topic === "string" && body.topic.trim()) ||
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
            ...(typeof body.oppId === "string" ? { oppId: body.oppId } : typeof body.opportunityId === "string" ? { oppId: body.opportunityId } : {}),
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

          return jsonResponse({
            ok: true,
            ...record,
            meetingId: record.id,
            url: record.joinUrl,
            join_url: record.joinUrl,
            topic: record.title,
            startAt: record.startAtMs,
            startTime: new Date(record.startAtMs).toISOString(),
          }, 201);
        }

        if (req.method === "GET" && pathname === "/video/meetings") {
          const filterStatus = url.searchParams.get("status")?.trim();
          const filterOppId = url.searchParams.get("oppId")?.trim();
          const meetings = [...st.meetings.values()].filter((m) => {
            if (filterStatus && m.status !== filterStatus) return false;
            if (filterOppId && m.oppId !== filterOppId) return false;
            return true;
          });
          return jsonResponse({ ok: true, meetings });
        }

        const meetingMatch = /^\/video\/meetings\/([^/]+)$/.exec(pathname);
        if (meetingMatch) {
          const meetingId = decodeURIComponent(meetingMatch[1]!);
          const existing = st.meetings.get(meetingId);
          if (!existing) return jsonResponse({ ok: false, error: "meeting_not_found" }, 404);

          if (req.method === "GET") {
            return jsonResponse({
              ok: true,
              ...existing,
              meetingId: existing.id,
              url: existing.joinUrl,
              join_url: existing.joinUrl,
              topic: existing.title,
              startAt: existing.startAtMs,
              startTime: new Date(existing.startAtMs).toISOString(),
            });
          }

          if (req.method === "PATCH") {
            const body = parseJsonBody(bodyText);
            if (!body) return jsonResponse({ ok: false, error: "invalid_json" }, 400);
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
            existing.updatedAtMs = clock.now();
            return jsonResponse({
              ok: true,
              ...existing,
              meetingId: existing.id,
              url: existing.joinUrl,
              join_url: existing.joinUrl,
              topic: existing.title,
              startAt: existing.startAtMs,
              startTime: new Date(existing.startAtMs).toISOString(),
            });
          }
        }

        return jsonResponse({ ok: false, error: `Unknown video path: ${req.method} ${pathname}` }, 404);
      }

      return jsonResponse({ ok: false, error: `Unknown work-comms path: ${req.method} ${pathname}` }, 404);
    },
  });

  return {
    server,
    origin: server.origin,
    workEmailApiUrl: `${server.origin}/work-email`,
    workEmailSendUrl: `${server.origin}/work-email/send`,
    workEmailApiKey,
    videoMeetingApiUrl: `${server.origin}/video`,
    videoMeetingsUrl: `${server.origin}/video/meetings`,
    videoMeetingApiKey,
    sentEmails: defaultState.emails,
    meetings: defaultState.meetings,
    emailsFor: (namespace?: string) => [...stateOf(namespace).emails],
    meetingsFor: (namespace?: string) => [...stateOf(namespace).meetings.values()],
    markRecipientBounced: (email: string, namespace?: string) => {
      stateOf(namespace).bouncedRecipients.add(email.trim().toLowerCase());
    },
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    reset: (namespace?: string) => {
      if (!namespace || namespace === "default") {
        server.clearFaults();
        server.clearTraffic();
      }
      resetState(namespace);
    },
    stop: () => server.stop(),
  };
}
