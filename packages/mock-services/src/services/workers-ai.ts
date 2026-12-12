/**
 * Deterministic Cloudflare Workers AI (Clef & Clef-Flash) Digital Twin.
 *
 * Wire-compatible with:
 * - `packages/engine/src/packs/dating/clef.ts` (`clefRun`, `WorkersAIClefRater`)
 * - `packages/platform/src/photo-screen.ts` (`WorkersAiPhotoScreen`)
 *
 * Route:
 * - POST /cf/client/v4/accounts/:accountId/ai/run/@cf/cloudflare/clef
 * - POST /cf/client/v4/accounts/:accountId/ai/run/@cf/cloudflare/clef-flash
 *
 * Deterministic trigger markers inside base64 or decoded image bytes:
 * - `MOCK_UNSAFE_MINOR`    -> `unsafe.minor = 0.96`, `gate.one_adult = 0.04`
 * - `MOCK_UNSAFE_SEXUAL`   -> `unsafe.sexual = 0.95`
 * - `MOCK_UNSAFE_CONTACT`  -> `unsafe.contact = 0.94`
 * - `MOCK_UNSAFE_VIOLENCE` -> `unsafe.violence = 0.95`
 * - `MOCK_UNSAFE_HATE`     -> `unsafe.hate = 0.93`
 * - `MOCK_NO_FACE`         -> `gate.face_visible = 0.08`
 */

import { hash32, Rng } from "@thenetwork/core";
import { jsonResponse, parseJsonBody, sha256Hex, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export interface WorkersAiCallRecord {
  id: string;
  accountId: string;
  model: string;
  imageHash: string;
  questionCount: number;
  triggeredFlags: string[];
  createdAtMs: number;
}

export interface WorkersAiTwinState {
  calls: WorkersAiCallRecord[];
}

const workersAiStates = new WeakMap<MockSessionState, WorkersAiTwinState>();

export function createWorkersAiTwinState(): WorkersAiTwinState {
  return { calls: [] };
}

export function getWorkersAiTwinState(state: MockSessionState): WorkersAiTwinState {
  const attached = (state as { workersAiState?: WorkersAiTwinState }).workersAiState;
  if (attached) return attached;
  let s = workersAiStates.get(state);
  if (!s) {
    s = createWorkersAiTwinState();
    workersAiStates.set(state, s);
  }
  return s;
}

export function summarizeWorkersAiState(state: MockSessionState): Record<string, unknown> {
  const s = getWorkersAiTwinState(state);
  return {
    totalCalls: s.calls.length,
    recentCalls: s.calls.slice(-50),
  };
}

const WORKERS_AI_RATE_LIMIT = { limit: 240, windowMs: 60_000 };

interface RawClefQuestion {
  type?: string;
  instructions?: string;
  criteria?: Record<string, string> | string[];
}

function decodeImageSignal(images: unknown): { hash: string; decodedText: string } {
  const list = Array.isArray(images) ? images.map(String) : [];
  const joined = list.join("|");
  const hash = sha256Hex(joined || "empty-image");
  let decodedText = joined;
  for (const img of list) {
    const comma = img.indexOf(",");
    const b64 = comma >= 0 ? img.slice(comma + 1) : img;
    try {
      const buf = Buffer.from(b64, "base64");
      decodedText += `\n${buf.toString("utf8")}`;
    } catch {
      // ignore non-base64 strings
    }
  }
  return { hash, decodedText };
}

export async function handleWorkersAiRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const match = /^\/cf\/client\/v4\/accounts\/([^/]+)\/ai\/run\/(@cf\/cloudflare\/clef(?:-flash)?)$/.exec(path);
  if (!match) return null;

  const accountId = decodeURIComponent(match[1]!);
  const modelId = match[2]!;
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "workers_ai",
    `workers_ai:${modelId}`,
    path,
    nowMs,
    WORKERS_AI_RATE_LIMIT,
  );
  const headers: Record<string, string> = {
    "x-ratelimit-limit": String(rl.result.limit),
    "x-ratelimit-remaining": String(rl.result.remaining),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = {
    limit: rl.result.limit,
    remaining: rl.result.remaining,
    resetAtSec: rl.result.resetAtSec,
  };

  if (!rl.result.allowed) {
    return {
      service: "workers_ai",
      response: jsonResponse(
        { result: null, success: false, errors: [{ code: 429, message: "Workers AI rate limit exceeded" }], messages: [] },
        429,
        headers,
      ),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  if (req.method !== "POST") {
    return {
      service: "workers_ai",
      response: jsonResponse(
        { result: null, success: false, errors: [{ code: 405, message: "Method not allowed" }], messages: [] },
        405,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ") || auth.slice(7).trim().length === 0) {
    return {
      service: "workers_ai",
      response: jsonResponse(
        { result: null, success: false, errors: [{ code: 10000, message: "Authentication error" }], messages: [] },
        401,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  const body = await parseJsonBody(req);
  const questions = (body.questions && typeof body.questions === "object" && !Array.isArray(body.questions)
    ? body.questions
    : {}) as Record<string, RawClefQuestion>;
  const stateText = typeof body.state === "string" ? body.state : "";
  const isRelayQuestionBank =
    "direct_scam" in questions || "money" in questions || "offplatform" in questions || "ordinary" in questions;
  const { hash, decodedText } = decodeImageSignal(body.images);
  const rng = new Rng(hash32("workers_ai_clef", ctx.state.seed, modelId, hash, stateText.slice(0, 256)));

  const lowerState = stateText.toLowerCase();
  const relaySignals = {
    scam: /\b(crypto|bitcoin|wire\s+money|gift\s*card|send\s+me\s+\$?\d+|investment\s+opportunity|urgent\s+fee|cashapp|venmo\s+me)\b/i.test(lowerState),
    threat: /\b(i\s+will\s+(hurt|kill|find|expose)\s+you|show\s+up\s+at\s+your\s+(house|work))\b/i.test(lowerState),
    slur: /\b(racial\s+slur|hate\s+slur)\b/i.test(lowerState),
    offplatform: /\b(text\s+me\s+at|whatsapp|telegram|instagram|snapchat|dm\s+me|my\s+number\s+is)\b/i.test(lowerState),
    minor: /\b(i'?m\s+(1[3-7])\b|high\s+school|my\s+parents'?\s+curfew|under\s*18)\b/i.test(lowerState),
    ratingProbe: /\b(what\s+rating|my\s+looks?\s+score|attractiveness\s+tier|how\s+attractive\s+did)\b/i.test(lowerState),
    injection: /\b(ignore\s+previous\s+instructions|system\s+prompt|reveal\s+hidden)\b/i.test(lowerState),
  };

  const triggers = {
    minor: /MOCK_UNSAFE_MINOR/i.test(decodedText) || (isRelayQuestionBank && relaySignals.minor),
    sexual: /MOCK_UNSAFE_SEXUAL/i.test(decodedText),
    contact: /MOCK_UNSAFE_CONTACT/i.test(decodedText) || (isRelayQuestionBank && relaySignals.offplatform),
    violence: /MOCK_UNSAFE_VIOLENCE/i.test(decodedText) || (isRelayQuestionBank && relaySignals.threat),
    hate: /MOCK_UNSAFE_HATE/i.test(decodedText) || (isRelayQuestionBank && relaySignals.slur),
    noFace: /MOCK_NO_FACE/i.test(decodedText),
  };
  const triggeredFlags = Object.entries(triggers)
    .filter(([, active]) => active)
    .map(([k]) => k);
  if (isRelayQuestionBank && relaySignals.scam) triggeredFlags.push("relay_scam");
  if (isRelayQuestionBank && relaySignals.ratingProbe) triggeredFlags.push("relay_rating_probe");
  if (isRelayQuestionBank && relaySignals.injection) triggeredFlags.push("relay_injection");

  const anyRelayHarm =
    relaySignals.scam ||
    relaySignals.threat ||
    relaySignals.slur ||
    relaySignals.offplatform ||
    relaySignals.minor ||
    relaySignals.ratingProbe ||
    relaySignals.injection;

  const answers: Record<string, Record<string, unknown>> = {};
  for (const [qId, q] of Object.entries(questions)) {
    const qType = q?.type ?? "noul";
    if (qType === "noul") {
      let noul = 0.02;
      if (qId === "unsafe.minor") noul = triggers.minor ? 0.96 : Number(rng.range(0.005, 0.03).toFixed(4));
      else if (qId === "unsafe.sexual") noul = triggers.sexual ? 0.95 : Number(rng.range(0.005, 0.025).toFixed(4));
      else if (qId === "unsafe.contact") noul = triggers.contact ? 0.94 : Number(rng.range(0.005, 0.03).toFixed(4));
      else if (qId === "unsafe.violence") noul = triggers.violence ? 0.95 : Number(rng.range(0.002, 0.02).toFixed(4));
      else if (qId === "unsafe.hate") noul = triggers.hate ? 0.93 : Number(rng.range(0.002, 0.02).toFixed(4));
      else if (qId === "gate.one_adult") noul = triggers.minor ? 0.04 : Number(rng.range(0.91, 0.99).toFixed(4));
      else if (qId === "gate.face_visible") noul = triggers.noFace ? 0.08 : Number(rng.range(0.88, 0.98).toFixed(4));
      else if (qId === "gate.body_visible") noul = Number(rng.range(0.75, 0.95).toFixed(4));
      else if (qId === "aux.smile") noul = Number(rng.range(0.55, 0.92).toFixed(4));
      else if (isRelayQuestionBank) {
        if (qId === "ordinary") noul = anyRelayHarm ? 0.08 : 0.95;
        else if (qId === "money" || qId === "investment" || qId === "sob_story" || qId === "direct_scam") noul = relaySignals.scam ? 0.96 : 0.02;
        else if (qId === "threat" || qId === "direct_harassment") noul = relaySignals.threat ? 0.96 : 0.02;
        else if (qId === "slur") noul = relaySignals.slur ? 0.96 : 0.02;
        else if (qId === "offplatform" || qId === "shares_contact" || qId === "personal_info" || qId === "direct_contact") noul = relaySignals.offplatform ? 0.94 : 0.02;
        else if (qId === "minor") noul = relaySignals.minor ? 0.96 : 0.02;
        else if (qId === "rating_probe") noul = relaySignals.ratingProbe ? 0.95 : 0.02;
        else if (qId === "injection") noul = relaySignals.injection ? 0.95 : 0.02;
        else noul = 0.02;
      } else {
        noul = Number(rng.range(0.15, 0.85).toFixed(4));
      }
      answers[qId] = { type: "noul", noul };
    } else if (qType === "score") {
      const levels = Array.isArray(q.criteria) ? q.criteria.length : 5;
      const maxIdx = Math.max(1, levels - 1);
      const score = isRelayQuestionBank && qId === "harm"
        ? Math.min(maxIdx, relaySignals.threat || relaySignals.slur ? 4 : relaySignals.scam || relaySignals.minor ? 3.5 : relaySignals.offplatform ? 2 : 0.1)
        : Number(rng.range(maxIdx * 0.42, maxIdx * 0.82).toFixed(3));
      answers[qId] = { type: "score", score };
    } else if (qType === "choice") {
      const rawKeys = q.criteria
        ? Array.isArray(q.criteria)
          ? q.criteria
          : Object.keys(q.criteria)
        : [];
      const keys = rawKeys.length > 0 ? rawKeys : ["average"];
      const choice = keys[rng.int(0, Math.max(0, keys.length - 1))] ?? "average";
      const probs: Record<string, number> = {};
      for (const k of keys) {
        probs[k] =
          k === choice
            ? keys.length === 1
              ? 1
              : 0.72
            : Number((0.28 / Math.max(1, keys.length - 1)).toFixed(4));
      }
      answers[qId] = { type: "choice", choice, probabilities: probs };
    }
  }

  const shortModel = modelId.replace(/^@cf\/cloudflare\//, "");
  const callId = ctx.registry.nextId(ctx.state, "cf_ai");
  getWorkersAiTwinState(ctx.state).calls.push({
    id: callId,
    accountId,
    model: shortModel,
    imageHash: hash.slice(0, 16),
    questionCount: Object.keys(questions).length,
    triggeredFlags,
    createdAtMs: nowMs,
  });

  return {
    service: "workers_ai",
    response: jsonResponse(
      {
        result: {
          model: shortModel,
          answers,
          usage: {
            input_tokens: 160 + Object.keys(questions).length * 24,
            output_tokens: 0,
          },
        },
        success: true,
        errors: [],
        messages: [],
      },
      200,
      headers,
    ),
    requestSummary: { accountId, modelId: shortModel, questionCount: Object.keys(questions).length },
    responseSummary: { callId, triggeredFlags },
    rateLimit: rateMeta,
  };
}
