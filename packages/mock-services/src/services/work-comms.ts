import {
  jsonResponse,
  parseJsonBody,
  sha256Hex,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  DailyRoomRecord,
  MockSessionState,
  WorkCommsEmailRecord,
  WorkCommsMeetingRecord,
} from "../state.ts";
import { onCitizenOutboundTouch, resolveCitizen } from "./citizens.ts";

const DAILY_ROOM_NAME_RE = /^[A-Za-z0-9_-]{1,41}$/;

const idempotencyHashes = new WeakMap<object, string>();

function idempotencyConflict(idempotencyKey: string): ServiceResult {
  return {
    service: "work_comms",
    response: jsonResponse({ ok: false, error: "idempotency_conflict" }, 409),
    requestSummary: { idempotencyKey, conflict: true },
    responseSummary: { error: "idempotency_conflict" },
  };
}

function b64urlEncode(raw: string): string {
  return Buffer.from(raw, "utf8").toString("base64url");
}

function buildResendBounceData(isSoft: boolean, reason: string): {
  type: "Transient" | "Permanent";
  subType: string;
  message: string;
} {
  return {
    type: isSoft ? "Transient" : "Permanent",
    subType: isSoft ? "MailboxFull" : "General",
    message: reason,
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

function serializeMeeting(rec: WorkCommsMeetingRecord): Record<string, unknown> {
  return {
    ok: true,
    ...rec,
    meetingId: rec.id,
    url: rec.joinUrl,
    join_url: rec.joinUrl,
    topic: rec.title,
    startAt: rec.startAtMs,
    startTime: new Date(rec.startAtMs).toISOString(),
  };
}

function serializeDailyRoom(rec: DailyRoomRecord): Record<string, unknown> {
  return {
    id: rec.id,
    name: rec.name,
    api_created: true,
    privacy: rec.privacy,
    url: rec.url,
    created_at: new Date(rec.createdAtMs).toISOString(),
    config: rec.config,
  };
}

export function summarizeWorkCommsState(state: MockSessionState): Record<string, unknown> {
  return {
    emails: state.workComms.emails.length,
    bouncedRecipients: [...state.workComms.bouncedRecipients].sort(),
    meetings: state.workComms.meetings.size,
    dailyRooms: state.workComms.dailyRooms.size,
  };
}

export async function handleWorkCommsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  if (!pathname.startsWith("/work-comms/")) return null;
  const sub = pathname.slice("/work-comms".length) || "/";
  const wc = ctx.state.workComms;
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "work_comms", `${req.method}:${sub}`, pathname, nowMs, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!rl.result.allowed) {
    return {
      service: "work_comms",
      response: jsonResponse({ ok: false, error: "rate_limit_exceeded" }, 429, {
        "retry-after": String(rl.result.retryAfterSec),
      }),
      rateLimit: { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec },
      chaosApplied: rl.chaosRuleId,
    };
  }

  const authHeader = req.headers.get("authorization");
  if (authHeader !== null) {
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || token === "invalid" || token === "bad_key" || token.startsWith("invalid_")) {
      return {
        service: "work_comms",
        response: jsonResponse({ error: "authentication-error", info: "Invalid bearer token" }, 401),
      };
    }
  }

  // ---- Work Email Routes ----
  if (sub === "/work-email/send" || sub === "/work-email/emails" || sub === "/emails") {
    if (req.method !== "POST") {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "method_not_allowed" }, 405),
      };
    }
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
    const ccList = normalizeEmailList(body.cc).filter((addr) => !dedupedTo.includes(addr));
    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    if (dedupedTo.length === 0 || !subject) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "missing_to_or_subject" }, 400),
      };
    }

    const fromAddr = typeof body.from === "string" && body.from.trim() ? body.from.trim() : "intros@peon.biz";
    const textBody = typeof body.text === "string" ? body.text : undefined;
    const htmlBody = typeof body.html === "string" ? body.html : undefined;
    const idempotencyKey =
      req.headers.get("idempotency-key")?.trim() ||
      (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined);
    const requestHash = sha256Hex(
      JSON.stringify({
        route: "work-email",
        to: dedupedTo,
        cc: ccList,
        from: fromAddr,
        subject,
        text: textBody ?? null,
        html: htmlBody ?? null,
        oppId: typeof body.oppId === "string" ? body.oppId : typeof body.opportunityId === "string" ? body.opportunityId : null,
        app: typeof body.app === "string" ? body.app : null,
        simulateBounce: body.simulateBounce === true,
        simulateSoftBounce: body.simulateSoftBounce === true,
        bounceType: typeof body.bounceType === "string" ? body.bounceType : null,
        bounceReason: typeof body.bounceReason === "string" ? body.bounceReason : null,
      }),
    );
    if (idempotencyKey) {
      const prev = wc.emailsByIdempotency.get(idempotencyKey);
      if (prev) {
        const prevHash = idempotencyHashes.get(prev);
        if (prevHash !== undefined && prevHash !== requestHash) {
          return idempotencyConflict(idempotencyKey);
        }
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
          requestSummary: { idempotencyKey, replayed: true },
          responseSummary: { id: prev.id, status: prev.status },
        };
      }
    }

    const id = ctx.registry.nextId(ctx.state, "wem");
    let citizenBounceType: "hard" | "soft" | undefined;
    for (const addr of dedupedTo) {
      const citizen = resolveCitizen(ctx.state, { email: addr });
      if (!citizen) continue;
      const touch = onCitizenOutboundTouch(ctx, {
        surface: "work_email",
        citizen,
        senderEmail: fromAddr,
        subject,
        text: textBody,
        html: htmlBody,
        emailId: id,
      });
      if (touch.immediateEmailOutcome === "hard_bounce") {
        citizenBounceType = "hard";
      } else if (touch.immediateEmailOutcome === "soft_bounce" && !citizenBounceType) {
        citizenBounceType = "soft";
      }
    }
    const hardBounced =
      body.simulateBounce === true ||
      dedupedTo.some((addr) => wc.bouncedRecipients.has(addr.toLowerCase())) ||
      citizenBounceType === "hard";
    const softBounced =
      !hardBounced &&
      (body.simulateSoftBounce === true ||
        body.bounceType === "soft" ||
        citizenBounceType === "soft");
    const bounced = hardBounced || softBounced;
    const record: WorkCommsEmailRecord = {
      id,
      to: dedupedTo,
      cc: ccList,
      from: fromAddr,
      subject,
      ...(textBody !== undefined ? { text: textBody } : {}),
      ...(htmlBody !== undefined ? { html: htmlBody } : {}),
      ...(typeof body.oppId === "string"
        ? { oppId: body.oppId }
        : typeof body.opportunityId === "string"
          ? { oppId: body.opportunityId }
          : {}),
      ...(typeof body.app === "string" ? { app: body.app } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      status: hardBounced ? "bounced" : softBounced ? "soft_bounced" : "sent",
      createdAtMs: nowMs,
      ...(bounced
        ? {
            bouncedAtMs: nowMs,
            bounceType: hardBounced ? "hard" : "soft",
            bounceReason:
              typeof body.bounceReason === "string"
                ? body.bounceReason
                : hardBounced
                  ? "hard_bounce"
                  : "soft_bounce_mailbox_busy",
          }
        : {}),
    };
    wc.emails.push(record);
    wc.emailsById.set(id, record);
    if (idempotencyKey) {
      wc.emailsByIdempotency.set(idempotencyKey, record);
      idempotencyHashes.set(record, requestHash);
    }

    const webhookIds: string[] = [];
    if (bounced) {
      const eventType = softBounced ? "email.delivery_delayed" : "email.bounced";
      const reason = record.bounceReason ?? (softBounced ? "soft_bounce_mailbox_busy" : "hard_bounce");
      const bounceEvent = {
        type: eventType,
        created_at: new Date(nowMs).toISOString(),
        data: {
          email_id: id,
          opportunityId: record.oppId ?? "",
          from: record.from,
          to: dedupedTo,
          subject: record.subject,
          bounce: buildResendBounceData(softBounced, reason),
          bounceType: hardBounced ? "hard" : "soft",
          tags: record.oppId ? [{ name: "opportunity_id", value: record.oppId }] : [],
        },
        id,
        to: dedupedTo,
        email: dedupedTo[0] ?? "",
        reason,
        timestampMs: nowMs,
      };
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "work_comms", eventType, bounceEvent);
      for (const d of deliveries) webhookIds.push(d.deliveryId);
    } else if (ctx.state.livingWorld.isEnabled()) {
      for (const recipient of record.to) {
        ctx.state.livingWorld.onEmailSent({
          provider: "work_comms",
          to: recipient,
          from: record.from,
          subject: record.subject,
          text: record.text ?? record.html ?? record.subject,
          emailId: id,
          opportunityId: record.oppId,
          nowMs,
        });
      }
    }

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
        ...(record.bounceType ? { bounceType: record.bounceType } : {}),
        ...(record.bounceReason ? { bounceReason: record.bounceReason } : {}),
      }),
      requestSummary: { toCount: dedupedTo.length, oppId: record.oppId },
      responseSummary: { id, status: record.status },
      ...(webhookIds.length ? { webhookTriggered: webhookIds } : {}),
    };
  }

  if (sub === "/work-email/reply" && req.method === "POST") {
    const body = await parseJsonBody(req);
    if (!body) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
      };
    }
    const emailId = typeof body.emailId === "string" ? body.emailId : typeof body.id === "string" ? body.id : undefined;
    const from = typeof body.from === "string" ? body.from.trim() : "";
    const text = typeof body.text === "string" ? body.text : "";
    const autoReply = body.autoReply === true;
    const rec =
      (emailId ? wc.emailsById.get(emailId) : undefined) ??
      (from ? [...wc.emails].reverse().find((e) => e.to.some((t) => t.toLowerCase() === from.toLowerCase())) : undefined);
    if (!from || !text) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "missing_from_or_text" }, 400),
      };
    }
    const replyId = ctx.registry.nextId(ctx.state, "wrep");
    const kindRaw = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "";
    const kind: "reply" | "ooo" | "stop" | "minor" =
      kindRaw === "ooo" || autoReply
        ? "ooo"
        : kindRaw === "stop"
          ? "stop"
          : kindRaw === "minor"
            ? "minor"
            : "reply";
    const reply = {
      id: replyId,
      from,
      subject: typeof body.subject === "string" && body.subject.trim() ? body.subject.trim() : `Re: ${rec?.subject ?? "Work intro"}`,
      text,
      kind,
      receivedAtMs: nowMs,
    };
    if (rec) {
      rec.replies = rec.replies ?? [];
      rec.replies.push(reply);
    }
    const evType = autoReply ? "email.ooo" : "email.replied";
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "work_comms", evType, {
      type: evType,
      id: replyId,
      emailId: rec?.id ?? emailId ?? null,
      from,
      text,
      autoReply,
      timestampMs: nowMs,
    });
    return {
      service: "work_comms",
      response: jsonResponse({ ok: true, id: replyId, emailId: rec?.id ?? null, reply, deliveries: deliveries.length }, 201),
      responseSummary: { id: replyId, evType },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (sub === "/work-email/bounce" && req.method === "POST") {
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
    const isSoft =
      (typeof body.bounceType === "string" && body.bounceType.trim().toLowerCase() === "soft") ||
      (typeof body.type === "string" && body.type.trim().toLowerCase() === "email.delivery_delayed");
    let bouncedCount = 0;
    if (id) {
      const rec = wc.emailsById.get(id);
      if (!rec) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "not_found" }, 404),
        };
      }
      rec.status = isSoft ? "soft_bounced" : "bounced";
      rec.bounceType = isSoft ? "soft" : "hard";
      rec.bouncedAtMs = nowMs;
      rec.bounceReason = reason;
      bouncedCount = 1;
    }
    if (email) {
      if (!isSoft) wc.bouncedRecipients.add(email);
      if (!id) {
        for (const rec of wc.emails) {
          if (rec.to.some((addr) => addr.toLowerCase() === email)) {
            rec.status = isSoft ? "soft_bounced" : "bounced";
            rec.bounceType = isSoft ? "soft" : "hard";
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
    const matchedRec =
      (id ? wc.emailsById.get(id) : undefined) ??
      (email ? wc.emails.find((r) => r.to.some((addr) => addr.toLowerCase() === email)) : undefined);
    const resolvedOppId =
      (typeof body.oppId === "string" && body.oppId.trim()) ||
      (typeof body.opportunityId === "string" && body.opportunityId.trim()) ||
      matchedRec?.oppId ||
      "";
    const resolvedEmailId = id ?? matchedRec?.id ?? ctx.registry.nextId(ctx.state, "wem");
    const eventType = isSoft ? "email.delivery_delayed" : "email.bounced";
    const resolvedFrom =
      typeof body.from === "string" && body.from.trim()
        ? body.from.trim()
        : (matchedRec?.from ?? "intros@peon.biz");
    const resolvedTo = email ? [email] : (matchedRec?.to ?? []);
    const bounceEvent = {
      type: eventType,
      created_at: new Date(nowMs).toISOString(),
      data: {
        email_id: resolvedEmailId,
        opportunityId: resolvedOppId,
        from: resolvedFrom,
        to: resolvedTo,
        subject: matchedRec?.subject ?? "Work Introduction",
        bounce: buildResendBounceData(isSoft, reason),
        tags: resolvedOppId ? [{ name: "opportunity_id", value: resolvedOppId }] : [],
      },
      ...(id ? { id } : {}),
      ...(email ? { email } : {}),
      reason,
      timestampMs: nowMs,
    };
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "work_comms", eventType, bounceEvent);
    return {
      service: "work_comms",
      response: jsonResponse({
        ok: true,
        bouncedCount,
        deliveries: deliveries.length,
        event: bounceEvent,
      }),
      responseSummary: { bouncedCount, deliveries: deliveries.length },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (sub === "/work-email/sent" && req.method === "GET") {
    const filterTo = url.searchParams.get("to")?.trim().toLowerCase();
    const filterStatus = url.searchParams.get("status")?.trim();
    const filterOppId = url.searchParams.get("oppId")?.trim() ?? url.searchParams.get("introId")?.trim();
    const filtered = wc.emails.filter((rec) => {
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

  // ---- Daily.co Meeting Tokens API (/v1/meeting-tokens, /video/v1/meeting-tokens, /meeting-tokens) ----
  const isDailyMeetingTokens =
    sub === "/v1/meeting-tokens" || sub === "/video/v1/meeting-tokens" || sub === "/meeting-tokens";
  if (isDailyMeetingTokens) {
    if (req.method !== "POST") {
      return {
        service: "work_comms",
        response: jsonResponse({ error: "invalid-request-error", info: "POST required for /v1/meeting-tokens" }, 405),
      };
    }
    const body = (await parseJsonBody(req)) ?? {};
    const props =
      body.properties && typeof body.properties === "object" && !Array.isArray(body.properties)
        ? (body.properties as Record<string, unknown>)
        : {};
    const roomName = typeof props.room_name === "string" ? props.room_name.trim() : undefined;
    if (roomName !== undefined && !DAILY_ROOM_NAME_RE.test(roomName)) {
      return {
        service: "work_comms",
        response: jsonResponse(
          { error: "invalid-request-error", info: "properties.room_name must be 1-41 characters matching ^[A-Za-z0-9_-]+$" },
          400,
        ),
      };
    }
    const iatSec = Math.floor(nowMs / 1000);
    const nbfSec = typeof props.nbf === "number" && Number.isFinite(props.nbf) ? Math.floor(props.nbf) : undefined;
    const expSec = typeof props.exp === "number" && Number.isFinite(props.exp) ? Math.floor(props.exp) : iatSec + 3600;
    const headerPart = b64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const claims: Record<string, unknown> = {
      d: "ntwrk",
      ...(roomName ? { r: roomName } : {}),
      ...(typeof props.user_name === "string" && props.user_name.trim() ? { u: props.user_name.trim() } : {}),
      o: props.is_owner === true,
      iat: iatSec,
      ...(nbfSec !== undefined ? { nbf: nbfSec } : {}),
      exp: expSec,
      jti: ctx.registry.nextId(ctx.state, "dmt"),
    };
    const payloadPart = b64urlEncode(JSON.stringify(claims));
    const sigPart = Buffer.from(sha256Hex(`daily-token:${ctx.state.seed}:${headerPart}.${payloadPart}`), "hex").toString("base64url");
    const token = `${headerPart}.${payloadPart}.${sigPart}`;
    return {
      service: "work_comms",
      response: jsonResponse({ token }, 200),
      requestSummary: { roomName: roomName ?? null, isOwner: props.is_owner === true },
      responseSummary: { minted: true, roomName: roomName ?? null },
    };
  }

  // ---- Daily.co REST Rooms API (/v1/rooms, /video/v1/rooms, /rooms) ----
  const isDailyRoomsRoot = sub === "/v1/rooms" || sub === "/video/v1/rooms" || sub === "/rooms";
  if (isDailyRoomsRoot) {
    if (req.method === "GET") {
      const data = [...wc.dailyRooms.values()].map(serializeDailyRoom);
      return {
        service: "work_comms",
        response: jsonResponse({ total_count: data.length, data }),
        responseSummary: { total_count: data.length },
      };
    }
    if (req.method === "POST") {
      const body = (await parseJsonBody(req)) ?? {};
      const hasExplicitName = typeof body.name === "string" && body.name.trim().length > 0;
      const requestedName = hasExplicitName
        ? (body.name as string).trim()
        : ctx.registry.nextId(ctx.state, "room");
      if (hasExplicitName && !DAILY_ROOM_NAME_RE.test(requestedName)) {
        return {
          service: "work_comms",
          response: jsonResponse(
            {
              error: "invalid-request-error",
              info: `Invalid Daily room name '${requestedName}': must be 1-41 characters matching ^[A-Za-z0-9_-]+$`,
            },
            400,
          ),
        };
      }
      const existing = wc.dailyRooms.get(requestedName);
      if (existing) {
        return {
          service: "work_comms",
          response: jsonResponse({ error: "invalid-request-error", info: `Room ${requestedName} already exists` }, 400),
        };
      }
      const privacy = body.privacy === "private" ? "private" : "public";
      const props =
        body.properties && typeof body.properties === "object" && !Array.isArray(body.properties)
          ? (body.properties as Record<string, unknown>)
          : {};
      const room: DailyRoomRecord = {
        id: ctx.registry.nextId(ctx.state, "drm"),
        name: requestedName,
        privacy,
        url: `https://ntwrk.daily.co/${requestedName}`,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        config: { ...props },
      };
      wc.dailyRooms.set(requestedName, room);
      return {
        service: "work_comms",
        response: jsonResponse(serializeDailyRoom(room), 200),
        requestSummary: { name: requestedName, privacy },
        responseSummary: { id: room.id, url: room.url },
      };
    }
  }

  const dailyRoomMatch = /^\/(?:video\/)?(?:v1\/)?rooms\/([^/]+)$/.exec(sub);
  if (dailyRoomMatch) {
    const roomName = decodeURIComponent(dailyRoomMatch[1]!);
    const existing = wc.dailyRooms.get(roomName);
    if (!existing) {
      return {
        service: "work_comms",
        response: jsonResponse({ error: "not-found", info: `Room ${roomName} not found` }, 404),
      };
    }
    if (req.method === "GET") {
      return {
        service: "work_comms",
        response: jsonResponse(serializeDailyRoom(existing), 200),
      };
    }
    if (req.method === "POST" || req.method === "PATCH") {
      const body = (await parseJsonBody(req)) ?? {};
      if (body.privacy === "private" || body.privacy === "public") {
        existing.privacy = body.privacy;
      }
      if (body.properties && typeof body.properties === "object" && !Array.isArray(body.properties)) {
        existing.config = { ...existing.config, ...(body.properties as Record<string, unknown>) };
      }
      existing.updatedAtMs = nowMs;
      return {
        service: "work_comms",
        response: jsonResponse(serializeDailyRoom(existing), 200),
      };
    }
    if (req.method === "DELETE") {
      wc.dailyRooms.delete(roomName);
      return {
        service: "work_comms",
        response: jsonResponse({ deleted: true, name: roomName }, 200),
      };
    }
  }

  // ---- Video Meetings API (/video/meetings & /meetings) ----
  const isMeetingsRoot = sub === "/video/meetings" || sub === "/meetings";
  if (isMeetingsRoot) {
    if (req.method === "POST") {
      const body = await parseJsonBody(req);
      if (!body) {
        return {
          service: "work_comms",
          response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
        };
      }
      const title =
        (typeof body.title === "string" && body.title.trim()) ||
        (typeof body.topic === "string" && body.topic.trim()) ||
        "Work Introduction";
      const explicitStartAtMs =
        typeof body.startAt === "number" && Number.isFinite(body.startAt)
          ? body.startAt
          : typeof body.startAtMs === "number" && Number.isFinite(body.startAtMs)
            ? body.startAtMs
            : typeof body.startTime === "string" && Number.isFinite(Date.parse(body.startTime))
              ? Date.parse(body.startTime)
              : undefined;
      const startAtMs = explicitStartAtMs ?? nowMs + 3_600_000;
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
      const idempotencyKey =
        req.headers.get("idempotency-key")?.trim() ||
        (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined);
      const requestHash = sha256Hex(
        JSON.stringify({
          route: "meetings",
          title,
          startAtMs: explicitStartAtMs ?? null,
          durationMinutes,
          participants,
          oppId: typeof body.oppId === "string" ? body.oppId : typeof body.opportunityId === "string" ? body.opportunityId : null,
          app: typeof body.app === "string" ? body.app : null,
          timezone: typeof body.timezone === "string" ? body.timezone : null,
        }),
      );
      if (idempotencyKey) {
        const prev = wc.meetingsByIdempotency.get(idempotencyKey);
        if (prev) {
          const prevHash = idempotencyHashes.get(prev);
          if (prevHash !== undefined && prevHash !== requestHash) {
            return idempotencyConflict(idempotencyKey);
          }
          return {
            service: "work_comms",
            response: jsonResponse(serializeMeeting(prev), 200),
            requestSummary: { idempotencyKey, replayed: true },
            responseSummary: { id: prev.id, status: prev.status },
          };
        }
      }
      const id = ctx.registry.nextId(ctx.state, "vmt");
      const record: WorkCommsMeetingRecord = {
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
        joinUrl: `https://meet.ntwrk.party/room/${id}`,
        hostUrl: `https://meet.ntwrk.party/host/${id}`,
        status: "scheduled",
        ...(idempotencyKey ? { idempotencyKey } : {}),
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      wc.meetings.set(id, record);
      if (idempotencyKey) {
        wc.meetingsByIdempotency.set(idempotencyKey, record);
        idempotencyHashes.set(record, requestHash);
      }
      return {
        service: "work_comms",
        response: jsonResponse(serializeMeeting(record), 201),
        requestSummary: { title, oppId: record.oppId },
        responseSummary: { id, joinUrl: record.joinUrl },
      };
    }

    if (req.method === "GET") {
      const filterStatus = url.searchParams.get("status")?.trim();
      const filterOppId = url.searchParams.get("oppId")?.trim();
      const meetings = [...wc.meetings.values()].filter((m) => {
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
  }

  const meetingRsvpMatch = /^\/(?:video\/)?meetings\/([^/]+)\/rsvp$/.exec(sub);
  if (meetingRsvpMatch && req.method === "POST") {
    const meetingId = decodeURIComponent(meetingRsvpMatch[1]!);
    const existing = wc.meetings.get(meetingId);
    if (!existing) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "meeting_not_found" }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const participant = typeof body?.participant === "string" ? body.participant.trim() : "";
    const rawStatus = typeof body?.status === "string" ? body.status.trim().toLowerCase() : "accepted";
    const status =
      rawStatus === "declined" || rawStatus === "tentative" ? rawStatus : ("accepted" as const);
    if (!participant) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "missing_participant" }, 400),
      };
    }
    existing.rsvps = existing.rsvps ?? {};
    existing.rsvps[participant] = status;
    existing.updatedAtMs = nowMs;
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "work_comms", "meeting.rsvp", {
      type: "meeting.rsvp",
      meetingId,
      participant,
      status,
      timestampMs: nowMs,
    });
    return {
      service: "work_comms",
      response: jsonResponse({ ok: true, meetingId, participant, status, rsvps: existing.rsvps }, 200),
      responseSummary: { meetingId, participant, status },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const meetingMatch = /^\/(?:video\/)?meetings\/([^/]+)$/.exec(sub);
  if (meetingMatch) {
    const meetingId = decodeURIComponent(meetingMatch[1]!);
    const existing = wc.meetings.get(meetingId);
    if (!existing) {
      return {
        service: "work_comms",
        response: jsonResponse({ ok: false, error: "meeting_not_found" }, 404),
      };
    }
    if (req.method === "GET") {
      return {
        service: "work_comms",
        response: jsonResponse(serializeMeeting(existing), 200),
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
        response: jsonResponse(serializeMeeting(existing), 200),
      };
    }
    if (req.method === "DELETE") {
      existing.status = "cancelled";
      existing.updatedAtMs = nowMs;
      return {
        service: "work_comms",
        response: jsonResponse({ ok: true, deleted: true, id: meetingId }, 200),
      };
    }
  }

  return {
    service: "work_comms",
    response: jsonResponse({ ok: false, error: `Unknown work-comms path: ${req.method} ${pathname}` }, 404),
  };
}
