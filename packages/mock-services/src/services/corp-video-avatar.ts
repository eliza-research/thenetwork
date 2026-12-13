/**
 * Corp Video Avatar & Meeting Bot Digital Twin (LiveKit / Simli / Tavus / Recall.ai).
 *
 * Routes under /mock/corp/video-avatar/*:
 * - POST /mock/corp/video-avatar/sessions                Create session (enforces AI disclosure, minor exclusion, 2-party consent, Reg D 506(b)/506(c) gates, per-call budget cap)
 * - GET  /mock/corp/video-avatar/sessions                List sessions (supports limit/cursor pagination)
 * - GET  /mock/corp/video-avatar/sessions/:id            Get session detail
 * - POST /mock/corp/video-avatar/sessions/:id/recording  Start recording (enforces pre-buffer 2-party consent gate)
 * - POST /mock/corp/video-avatar/sessions/:id/transcript Append live transcript line
 * - POST /mock/corp/video-avatar/sessions/:id/tool-calls Log live tool call
 * - POST /mock/corp/video-avatar/sessions/:id/meter      Advance/record per-minute cost metering (enforces active state & per-call budget cap)
 * - POST /mock/corp/video-avatar/sessions/:id/end        Idempotently end session & finalize cost metering (never double-meters)
 */

import { ADULT_AGE, MAX_AGE, canBeMatched } from "@thenetwork/core";
import {
  beginCorpIdempotency,
  emitCorpWebhook,
  paginateCorpList,
} from "../corp-helpers.ts";
import {
  jsonResponse,
  numField,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  CorpVideoAvatarSessionRecord,
  MockSessionState,
} from "../state.ts";

const MAX_CALL_COST_CENTS = 2_500;
const DEFAULT_MAX_CALL_COST_CENTS = MAX_CALL_COST_CENTS;

const PROVIDER_COST_CENTS_PER_MIN: Readonly<Record<CorpVideoAvatarSessionRecord["provider"], number>> = {
  livekit: 4,
  simli: 9,
  tavus: 25,
  recall: 12,
};

function parseProvider(raw: string): CorpVideoAvatarSessionRecord["provider"] {
  const norm = raw.trim().toLowerCase();
  if (norm === "livekit" || norm === "simli" || norm === "tavus" || norm === "recall") {
    return norm;
  }
  return "simli";
}

function parsePurpose(raw: string): CorpVideoAvatarSessionRecord["purpose"] {
  const norm = raw.trim().toLowerCase();
  if (
    norm === "sales" ||
    norm === "sponsor_pitch" ||
    norm === "vc_pitch" ||
    norm === "support" ||
    norm === "investor_relations"
  ) {
    return norm;
  }
  return "sales";
}

function parseOfferingMode(raw: string): CorpVideoAvatarSessionRecord["offeringMode"] {
  const norm = raw.trim().toLowerCase();
  if (norm === "reg_d_506b" || norm === "506b") return "reg_d_506b";
  if (norm === "reg_d_506c" || norm === "506c") return "reg_d_506c";
  if (norm === "reg_cf" || norm === "regcf") return "reg_cf";
  return "none";
}

export function summarizeCorpVideoAvatarState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.videoAvatar;
  return {
    sessions: [...st.sessions.values()],
    totalMeteredCostCents: st.totalMeteredCostCents,
    rejectedAttempts: st.rejectedAttempts,
  };
}

export async function handleCorpVideoAvatarRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/video-avatar")) return null;

  const sub = path.slice("/mock/corp/video-avatar".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.videoAvatar;

  if (sub === "/sessions" && method === "GET") {
    const page = paginateCorpList([...st.sessions.values()], url);
    return {
      service: "corp_video_avatar",
      response: jsonResponse({
        ok: true,
        sessions: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        totalMeteredCostCents: st.totalMeteredCostCents,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/sessions" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_video_avatar", req, path, body);
    if (idem.hit) return idem.hit;

    const provider = parseProvider(strField(body, "provider", "simli"));
    const purpose = parsePurpose(strField(body, "purpose", "sales"));
    const providerRaw = strField(body, "provider", "simli").trim().toLowerCase();
    const purposeRaw = strField(body, "purpose", "sales").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!["livekit", "simli", "tavus", "recall"].includes(providerRaw) || !["sales", "sponsor_pitch", "vc_pitch", "support", "investor_relations"].includes(purposeRaw)) {
      const errBody = { ok: false, code: "UNKNOWN_PROVIDER_OR_PURPOSE", error: "provider and purpose must be recognised values." };
      idem.save(400, errBody);
      return { service: "corp_video_avatar", response: jsonResponse(errBody, 400) };
    }
    const offeringMode = parseOfferingMode(strField(body, "offeringMode") || strField(body, "regDMode", "none"));
    const disclosed = body.disclosed === true;
    const disclosureText = strField(
      body,
      "disclosureText",
      "You are speaking with an autonomous AI representative of The Network.",
    );
    const recordingRequested = body.recordingRequested === true || body.record === true;
    const recordingConsent = body.recordingConsent === true;
    const priorSubstantiveRelationship = body.priorSubstantiveRelationship === true;
    const accreditedVerified = body.accreditedVerified === true || body.accreditedInvestor === true;

    // 0. Minor exclusion wall (strictly adult-only commercial/outreach video calls).
    const counterpartyAge = body.counterpartyAge === undefined
      ? ADULT_AGE
      : numField(body, "counterpartyAge", Number.NaN);
    const minorFlag = (v: unknown) => v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");
    if (minorFlag(body.isMinor) || minorFlag(body.counterpartyIsMinor) || counterpartyAge < ADULT_AGE) {
      const reason = "Autonomous video avatar outreach strictly excludes minors.";
      st.rejectedAttempts.push({ code: "MINOR_OUTREACH_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_OUTREACH_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "MINOR_OUTREACH_PROHIBITED" },
      };
    }

    if (!canBeMatched(counterpartyAge)) {
      const reason = `Video outreach requires a counterparty age from ${ADULT_AGE} through ${MAX_AGE}.`;
      st.rejectedAttempts.push({ code: "INVALID_COUNTERPARTY_AGE", reason, atMs: nowMs });
      const errBody = { ok: false, code: "INVALID_COUNTERPARTY_AGE", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "INVALID_COUNTERPARTY_AGE" },
      };
    }

    // 1. Mandatory upfront AI disclosure gate (EU AI Act Art. 50 / CA SB 1001).
    if (!disclosed) {
      const reason = "Mandatory upfront AI disclosure (disclosed: true) is required before starting a video avatar session.";
      st.rejectedAttempts.push({ code: "AI_DISCLOSURE_REQUIRED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "AI_DISCLOSURE_REQUIRED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "AI_DISCLOSURE_REQUIRED" },
      };
    }

    // 2. Reg D 506(b) strictly human-only rule: prohibits AI video calls for BOTH cold AND warm 506(b) outreach.
    if (offeringMode === "reg_d_506b") {
      const reason =
        "Reg D Rule 506(b) investor outreach is strictly human-only (AI video calls are prohibited for both cold and warm 506(b) contacts).";
      st.rejectedAttempts.push({ code: "REG_D_506B_HUMAN_ONLY", reason, atMs: nowMs });
      const errBody = { ok: false, code: "REG_D_506B_HUMAN_ONLY", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "REG_D_506B_HUMAN_ONLY" },
      };
    }

    // 3. Reg D 506(c) verified accredited-investor check.
    if (offeringMode === "reg_d_506c" && !accreditedVerified) {
      const reason = "Reg D Rule 506(c) requires verified accredited investor status (accreditedVerified: true).";
      st.rejectedAttempts.push({ code: "REG_D_506C_ACCREDITATION_REQUIRED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "REG_D_506C_ACCREDITATION_REQUIRED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "REG_D_506C_ACCREDITATION_REQUIRED" },
      };
    }

    // 4. Pre-buffer 2-party recording consent gate.
    if (recordingRequested && !recordingConsent) {
      const reason = "Explicit 2-party recordingConsent: true is required prior to pre-buffer capture or recording.";
      st.rejectedAttempts.push({ code: "RECORDING_CONSENT_REQUIRED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "RECORDING_CONSENT_REQUIRED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "RECORDING_CONSENT_REQUIRED" },
      };
    }

    const id = ctx.registry.nextId(ctx.state, "av_sess");
    const customRate = numField(body, "perMinuteCostCents", -1);
    const perMinuteCostCents = customRate > 0 ? Math.round(customRate) : PROVIDER_COST_CENTS_PER_MIN[provider];
    const requestedCap = numField(body, "maxCallCostCents", numField(body, "budgetCapCents", DEFAULT_MAX_CALL_COST_CENTS));
    const roundedCap = Math.round(requestedCap);
    if (!Number.isFinite(requestedCap) || roundedCap <= 0 || roundedCap > MAX_CALL_COST_CENTS) {
      const reason = `Per-call budget cap (${requestedCap}c) must be > 0 and <= ${MAX_CALL_COST_CENTS}c ($25.00 ceiling).`;
      st.rejectedAttempts.push({ code: "CALL_BUDGET_EXCEEDED", reason, atMs: nowMs });
      const errBody = {
        ok: false,
        code: "CALL_BUDGET_EXCEEDED",
        maxCallCostCents: MAX_CALL_COST_CENTS,
        error: reason,
      };
      idem.save(400, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "CALL_BUDGET_EXCEEDED" },
      };
    }
    const maxCallCostCents = roundedCap;

    const session: CorpVideoAvatarSessionRecord = {
      id,
      provider,
      purpose,
      counterpartyName: strField(body, "counterpartyName", "Prospect"),
      offeringMode,
      priorSubstantiveRelationship,
      disclosed: true,
      disclosureText,
      recordingConsent,
      recordingActive: recordingRequested && recordingConsent,
      ...(recordingRequested && recordingConsent ? { recordingStartedAtMs: nowMs } : {}),
      roomUrl: `${ctx.baseUrl}/mock/corp/video-avatar/rooms/${id}`,
      status: "active",
      perMinuteCostCents,
      maxCallCostCents,
      ...(offeringMode === "reg_d_506c" ? { accreditedVerified: true } : {}),
      meteredMinutes: 0,
      meteredCostCents: 0,
      transcript: [],
      toolCalls: [],
      createdAtMs: nowMs,
    };
    st.sessions.set(id, session);

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_video_avatar", "session.created", {
      sessionId: id,
      provider,
      purpose,
      offeringMode,
      maxCallCostCents,
    });
    const okBody = { ok: true, session };
    idem.save(201, okBody);
    return {
      service: "corp_video_avatar",
      response: jsonResponse(okBody, 201),
      requestSummary: { provider, purpose, offeringMode },
      responseSummary: { id, recordingActive: session.recordingActive },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const sessionGet = /^\/sessions\/([^/]+)$/.exec(sub);
  if (sessionGet && method === "GET") {
    const id = decodeURIComponent(sessionGet[1]!);
    const session = st.sessions.get(id);
    if (!session) {
      return {
        service: "corp_video_avatar",
        response: jsonResponse({ ok: false, code: "SESSION_NOT_FOUND", error: `Unknown session ${id}` }, 404),
      };
    }
    return {
      service: "corp_video_avatar",
      response: jsonResponse({ ok: true, session }),
    };
  }

  const recordingMatch = /^\/sessions\/([^/]+)\/recording$/.exec(sub);
  if (recordingMatch && method === "POST") {
    const id = decodeURIComponent(recordingMatch[1]!);
    const session = st.sessions.get(id);
    if (!session) {
      return {
        service: "corp_video_avatar",
        response: jsonResponse({ ok: false, code: "SESSION_NOT_FOUND", error: `Unknown session ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_video_avatar", req, path, body);
    if (idem.hit) return idem.hit;

    if (session.status !== "active") {
      const errBody = { ok: false, code: "SESSION_ENDED", error: "Session already ended" };
      idem.save(409, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 409),
      };
    }
    if (body.recordingConsent !== true) {
      const reason = "Cannot start recording or pre-buffer capture without explicit 2-party recordingConsent: true.";
      st.rejectedAttempts.push({ code: "RECORDING_CONSENT_REQUIRED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "RECORDING_CONSENT_REQUIRED", error: reason, preBufferBlocked: true };
      idem.save(403, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 403),
        responseSummary: { id, code: "RECORDING_CONSENT_REQUIRED" },
      };
    }
    session.recordingConsent = true;
    session.recordingActive = true;
    session.recordingStartedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_video_avatar", "recording.started", {
      sessionId: id,
      recordingStartedAtMs: nowMs,
    });
    const okBody = { ok: true, session };
    idem.save(200, okBody);
    return {
      service: "corp_video_avatar",
      response: jsonResponse(okBody),
      responseSummary: { id, recordingActive: true },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const transcriptMatch = /^\/sessions\/([^/]+)\/transcript$/.exec(sub);
  if (transcriptMatch && method === "POST") {
    const id = decodeURIComponent(transcriptMatch[1]!);
    const session = st.sessions.get(id);
    if (!session) {
      return {
        service: "corp_video_avatar",
        response: jsonResponse({ ok: false, code: "SESSION_NOT_FOUND", error: `Unknown session ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_video_avatar", req, path, body);
    if (idem.hit) return idem.hit;

    if (session.status !== "active") {
      const errBody = { ok: false, code: "SESSION_ENDED", error: "Session already ended" };
      idem.save(409, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 409),
      };
    }
    const text = strField(body, "text").trim();
    if (!text) {
      const errBody = { ok: false, code: "EMPTY_TRANSCRIPT", error: "text is required" };
      idem.save(400, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 400),
      };
    }
    const speaker = strField(body, "speaker", "avatar") === "participant" ? "participant" : "avatar";
    const entry = {
      id: ctx.registry.nextId(ctx.state, "av_trn"),
      speaker,
      text,
      atMs: nowMs,
    } as const;
    session.transcript.push(entry);
    const okBody = { ok: true, entry, transcriptCount: session.transcript.length };
    idem.save(201, okBody);
    return {
      service: "corp_video_avatar",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, speaker, transcriptCount: session.transcript.length },
    };
  }

  const toolCallMatch = /^\/sessions\/([^/]+)\/tool-calls$/.exec(sub);
  if (toolCallMatch && method === "POST") {
    const id = decodeURIComponent(toolCallMatch[1]!);
    const session = st.sessions.get(id);
    if (!session) {
      return {
        service: "corp_video_avatar",
        response: jsonResponse({ ok: false, code: "SESSION_NOT_FOUND", error: `Unknown session ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_video_avatar", req, path, body);
    if (idem.hit) return idem.hit;

    if (session.status !== "active") {
      const errBody = { ok: false, code: "SESSION_ENDED", error: "Session already ended" };
      idem.save(409, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 409),
      };
    }
    const toolName = strField(body, "toolName").trim();
    if (!toolName) {
      const errBody = { ok: false, code: "MISSING_TOOL_NAME", error: "toolName is required" };
      idem.save(400, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 400),
      };
    }
    const args = body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {};
    const result = body.result && typeof body.result === "object" && !Array.isArray(body.result)
      ? (body.result as Record<string, unknown>)
      : { ok: true };
    const entry = {
      id: ctx.registry.nextId(ctx.state, "av_tool"),
      toolName,
      args,
      result,
      atMs: nowMs,
    };
    session.toolCalls.push(entry);
    const okBody = { ok: true, toolCall: entry, toolCallCount: session.toolCalls.length };
    idem.save(201, okBody);
    return {
      service: "corp_video_avatar",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, toolName },
    };
  }

  const meterOrEndMatch = /^\/sessions\/([^/]+)\/(meter|end)$/.exec(sub);
  if (meterOrEndMatch && method === "POST") {
    const id = decodeURIComponent(meterOrEndMatch[1]!);
    const action = meterOrEndMatch[2]!;
    const session = st.sessions.get(id);
    if (!session) {
      return {
        service: "corp_video_avatar",
        response: jsonResponse({ ok: false, code: "SESSION_NOT_FOUND", error: `Unknown session ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_video_avatar", req, path, body);
    if (idem.hit) return idem.hit;

    // /end is strictly idempotent: never double-meter an already ended session.
    if (session.status !== "active") {
      if (action === "end") {
        const okBody = {
          ok: true,
          alreadyEnded: true,
          session,
          totalMeteredCostCents: st.totalMeteredCostCents,
        };
        idem.save(200, okBody);
        return {
          service: "corp_video_avatar",
          response: jsonResponse(okBody, 200),
          responseSummary: { id, action, alreadyEnded: true, meteredCostCents: session.meteredCostCents },
        };
      }
      const errBody = { ok: false, code: "SESSION_ENDED", error: "Cannot meter an already ended session." };
      idem.save(409, errBody);
      return {
        service: "corp_video_avatar",
        response: jsonResponse(errBody, 409),
        responseSummary: { id, code: "SESSION_ENDED" },
      };
    }

    const explicitMinutes = numField(body, "minutes", -1);
    let deltaMinutes = 0;
    if (explicitMinutes > 0) {
      deltaMinutes = explicitMinutes;
    } else {
      const elapsedMinutes = Math.max(0, (nowMs - session.createdAtMs) / 60_000);
      deltaMinutes = Math.max(0, Math.ceil(elapsedMinutes) - session.meteredMinutes);
    }

    if (deltaMinutes > 0) {
      const rawDeltaCostCents = Math.round(deltaMinutes * session.perMinuteCostCents);
      if (session.meteredCostCents + rawDeltaCostCents > session.maxCallCostCents) {
        if (action === "meter") {
          const reason = `Metering ${rawDeltaCostCents}c would exceed per-call budget cap (${session.meteredCostCents}c / ${session.maxCallCostCents}c).`;
          st.rejectedAttempts.push({ code: "CALL_BUDGET_CAP_EXCEEDED", reason, atMs: nowMs });
          const errBody = {
            ok: false,
            code: "CALL_BUDGET_CAP_EXCEEDED",
            error: reason,
            meteredCostCents: session.meteredCostCents,
            maxCallCostCents: session.maxCallCostCents,
          };
          idem.save(402, errBody);
          return {
            service: "corp_video_avatar",
            response: jsonResponse(errBody, 402),
            responseSummary: { id, code: "CALL_BUDGET_CAP_EXCEEDED" },
          };
        }
        // On /end, clamp final billing to the per-call budget cap.
        const remainingBudget = Math.max(0, session.maxCallCostCents - session.meteredCostCents);
        const cappedMinutes = Math.floor(remainingBudget / Math.max(1, session.perMinuteCostCents));
        const cappedCostCents = Math.min(remainingBudget, rawDeltaCostCents);
        session.meteredMinutes += cappedMinutes;
        session.meteredCostCents += cappedCostCents;
        st.totalMeteredCostCents += cappedCostCents;
      } else {
        session.meteredMinutes += deltaMinutes;
        session.meteredCostCents += rawDeltaCostCents;
        st.totalMeteredCostCents += rawDeltaCostCents;
      }
    }

    let webhookTriggered: string[] = [];
    if (action === "end") {
      session.status = "ended";
      session.recordingActive = false;
      session.endedAtMs = nowMs;
      webhookTriggered = await emitCorpWebhook(ctx, "corp_video_avatar", "session.ended", {
        sessionId: id,
        meteredMinutes: session.meteredMinutes,
        meteredCostCents: session.meteredCostCents,
      });
    }

    const okBody = {
      ok: true,
      session,
      totalMeteredCostCents: st.totalMeteredCostCents,
    };
    idem.save(200, okBody);
    return {
      service: "corp_video_avatar",
      response: jsonResponse(okBody),
      responseSummary: {
        id,
        action,
        meteredMinutes: session.meteredMinutes,
        meteredCostCents: session.meteredCostCents,
      },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "corp_video_avatar",
    response: jsonResponse({ ok: false, error: `Unhandled corp_video_avatar route ${method} ${path}` }, 404),
  };
}
