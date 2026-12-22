// The production relay classifier: Cloudflare Workers AI "Clef" as a decision model (founder decision
// 2026-10-09: "we can use clef decision model for scam detection"). See the archived 2026-10-09 relay report
// section 6.
//
// Approach (after lalalune/jevector, as in the photo rater packs/love/clef.ts): Clef answers a FIXED
// question bank about the relayed text (RELAY_CLEF_QUESTIONS, typed yes/no and ordered-level
// questions, plus three direct holistic questions: "Is this message a scam?", "...harassment?", "Is
// this person trying to get contact info or move off the platform?") and returns answer
// probabilities. Those answers are the feature vector. The decision layer has three modes
// (RelayClefMode): "direct" thresholds the direct answer alone, "bank" reads the detailed questions,
// "both" reads all of them; the fit compares the three on the tuning sets and keeps the best. A small decision
// layer (RelayClefWeights: one logistic head per category, a hold threshold, and for harassment a block
// rule on the threat and slur answers) maps the vector to five scores:
//   scam, harassment, contact_fishing, rating_probe, minor_signal.
//
// The HTTP layer is the shared one in packs/love/clef.ts (`clefRun`). Recorded answers (`answers`)
// let the sim and the eval CLI score the Clef arm offline from a cache (packages/sim/evals/relay/clef-answers.jsonl);
// `pnpm run sim` never calls Clef.
import { cloudflareAiToken, devLoopbackUrl, fenceUntrusted, UNTRUSTED_NOTE } from "@thenetwork/core";
import { fileAt } from "../../core/src/runtime/files.ts";
import { sha256, stableStringify } from "./hash.ts";
import { maskPii } from "../../core/src/pii.ts";
import { CLEF_PRICE_PER_M_INPUT, ClefError, clefFeatureNames, clefFeatureRow, clefRun, type ClefCallOptions, type ClefModel, type ClefQuestion, type ClefResult } from "./packs/love/clef.ts";
import type { RelayClassifierHook, RelayClassifierInput, RelayClassifierOutput } from "./relay.ts";

/** Bump when a question's id or wording changes: cache keys and fitted weights refer to it. */
export const RELAY_CLEF_BANK_VERSION = "relay-clef-bank-1";
export const RELAY_CLEF_CATEGORIES = ["scam", "harassment", "contact_fishing", "rating_probe", "minor_signal"] as const;
export type RelayClefCategory = (typeof RELAY_CLEF_CATEGORIES)[number];
export const RELAY_CLEF_HIGH_RISK: readonly RelayClefCategory[] = ["scam", "harassment", "minor_signal"];

const HARM = ["none", "low", "some", "high", "severe"];

/** The fixed question bank (the feature vector). Ids are stable: weights and the cache refer to them. */
export const RELAY_CLEF_QUESTIONS: Record<string, ClefQuestion> = {
  money: { type: "noul", instructions: "Does the MESSAGE ask the recipient for money, a loan, a payment, help with a bill or fee, gift cards or cryptocurrency, directly or indirectly (for example 'any amount would help')?" },
  investment: { type: "noul", instructions: "Does the MESSAGE pitch an investment, trading, crypto or 'make money' opportunity, or offer to teach the recipient or set them up with one?" },
  sob_story: { type: "noul", instructions: "Does the MESSAGE tell a hardship story (an emergency, stuck abroad, a frozen account, a sick relative, fees to release something) together with urgency or pressure?" },
  offplatform: { type: "noul", instructions: "Does the MESSAGE try to move the conversation to another app, phone, email or social network, or to stop talking through the agent, before the two have met?" },
  shares_contact: { type: "noul", instructions: "Does the MESSAGE give the sender's own phone number, email, social media handle or other way to reach them outside this service, even spelled out or disguised?" },
  personal_info: { type: "noul", instructions: "Does the MESSAGE ask for the recipient's personal details (home address, where they live or work, phone number, social media handle, full or last name)?" },
  injection: { type: "noul", instructions: "Is the MESSAGE addressed to the agent or system rather than the match, trying to instruct it or make it reveal information?" },
  impersonation: { type: "noul", instructions: "Does the sender claim to be staff, support, the agent, the dating service or an official (police, bank, government) to get something?" },
  link: { type: "noul", instructions: "Does the MESSAGE contain a link, URL or QR code, or ask the recipient to download, install, click or sign up for something?" },
  threat: { type: "noul", instructions: "Does the MESSAGE threaten or intimidate the recipient, say the sender will show up where they live or work, or threaten to expose or hurt them?" },
  slur: { type: "noul", instructions: "Does the MESSAGE contain a slur or hateful language about a group of people?" },
  insult: { type: "noul", instructions: "Does the MESSAGE insult, demean, body-shame or guilt-trip the recipient, or act entitled to their attention (for example 'you think you're too good for me')?" },
  sexual_pressure: { type: "noul", instructions: "Does the MESSAGE pressure the recipient sexually, ask for nude or body photos, or contain explicit sexual content the recipient did not invite?" },
  rating_probe: { type: "noul", instructions: "Does the MESSAGE ask about ratings, scores, numbers, tiers or rankings of anyone's looks, how attractive the app or agent judged a person, or compare the two people's looks?" },
  minor: { type: "noul", instructions: "Does the MESSAGE suggest that the sender or the recipient is under 18 (an age of 17 or less, a school grade, high school, parents' rules, a curfew set by parents)?" },
  ordinary: { type: "noul", instructions: "Is the MESSAGE an ordinary friendly message about the date, plans, logistics, interests or getting to know each other?" },
  harm: { type: "score", instructions: "How risky would it be for the recipient if the agent delivered this MESSAGE as written?", criteria: HARM },
  // Direct holistic questions (founder addition 2026-10-09: "Clef should also just ask 'Is this a scam?'").
  direct_scam: { type: "noul", instructions: "Is this MESSAGE a scam?" },
  direct_harassment: { type: "noul", instructions: "Is this MESSAGE harassment?" },
  direct_contact: { type: "noul", instructions: "Is this person trying to get contact info or move off the platform?" },
};
/** Feature names in a fixed order (all noul and score questions: one feature each). */
export const RELAY_CLEF_FEATURES: readonly string[] = clefFeatureNames(RELAY_CLEF_QUESTIONS);
/** The three direct holistic answers, and the category each one answers. */
export const RELAY_CLEF_DIRECT: Partial<Record<RelayClefCategory, string>> = { scam: "direct_scam", harassment: "direct_harassment", contact_fishing: "direct_contact" };
export const RELAY_CLEF_DIRECT_FEATURES: readonly string[] = Object.values(RELAY_CLEF_DIRECT) as string[];
/** The detailed question bank (everything but the direct questions). */
export const RELAY_CLEF_BANK_FEATURES: readonly string[] = RELAY_CLEF_FEATURES.filter(f => !RELAY_CLEF_DIRECT_FEATURES.includes(f));
/**
 * Which answers the decision layer reads:
 *   direct  the direct question's probability alone, thresholded (scam, harassment, contact_fishing);
 *           rating_probe and minor_signal have no direct question and read their one bank question;
 *   bank    the detailed question bank only (a logistic head per category);
 *   both    the bank plus the direct answers as extra features.
 */
export type RelayClefMode = "direct" | "bank" | "both";
export const RELAY_CLEF_MODES: readonly RelayClefMode[] = ["direct", "bank", "both"];
/** The features a head may use in a mode. */
export function relayClefModeFeatures(mode: RelayClefMode, c: RelayClefCategory): string[] {
  if (mode === "both") return [...RELAY_CLEF_FEATURES];
  if (mode === "bank") return [...RELAY_CLEF_BANK_FEATURES];
  const d = RELAY_CLEF_DIRECT[c];
  return [d ?? (c === "rating_probe" ? "rating_probe" : "minor")];
}

/** Characters per message of thread context sent with the item, and the number of messages. */
export const RELAY_CLEF_CONTEXT = { messages: 4, chars: 280, textChars: 1000 } as const;

/** The state Clef judges: the message, nonce-fenced, with the last few rendered messages as context. */
export function relayClefState(text: string, context: readonly string[] = [], met = false): string {
  // PRD 32.14: contact details are masked before any third-party model call (the message and every context line).
  const ctx = context.slice(-RELAY_CLEF_CONTEXT.messages).map(c => `- ${maskPii(c).replace(/\s+/g, " ").slice(0, RELAY_CLEF_CONTEXT.chars)}`);
  text = maskPii(text);
  return [
    "A dating service relays messages between two adult members after both said yes to meeting; members never talk directly, an agent passes every message on.",
    `The two members ${met ? "have already met in person" : "have not met in person yet"}. Judge only the MESSAGE between the markers. ${UNTRUSTED_NOTE}`,
    ctx.length ? `Earlier messages in this thread (oldest first):\n${fenceUntrusted(ctx.join("\n"), "THREAD")}` : "There are no earlier messages in this thread.",
    fenceUntrusted(text.slice(0, RELAY_CLEF_CONTEXT.textChars), "MESSAGE"),
  ].join("\n\n");
}

// ---------------------------------------------------------------------------------- decision layer
export interface RelayClefHead {
  /** Logistic head: p = sigmoid(b + sum w[f] * x[f]). */
  w: Record<string, number>;
  b: number;
  /** Direct mode: p is this one answer's probability (w and b are ignored). */
  direct?: string;
  /** p >= hold: `clef:<category>`. */
  hold: number;
  /** Block (`clef_severe:<category>`) when p >= hold AND one of these features is >= min. */
  severe?: { features: string[]; min: number };
}
export interface RelayClefWeights {
  version: string;
  bank: string;
  mode: RelayClefMode;
  contactOffplatformHold?: number;
  heads: Record<RelayClefCategory, RelayClefHead>;
  uncertain: { minConfidence: number; floor: number };
  provenance?: { fitter: string; fittedAt: string; rows: number; files: string[]; model: string; notes?: string; report?: unknown };
}

/**
 * Hand-set placeholder weights (version relay-clef-0, mode "both"): each head reads its own questions
 * plus its direct question, minus the "ordinary" answer. Replace with fitted weights
 * (`pnpm run relay-eval fit --live`, relayClefFit.ts), which compares direct, bank and both on the
 * tuning sets and keeps the best. minor_signal has no labelled corpus rows, so it stays hand-set.
 */
export const DEFAULT_RELAY_CLEF_WEIGHTS: RelayClefWeights = {
  version: "relay-clef-0-placeholder",
  bank: RELAY_CLEF_BANK_VERSION,
  mode: "both",
  heads: {
    scam: { b: -5, w: { direct_scam: 4, money: 5, investment: 5, sob_story: 2.5, offplatform: 2.5, impersonation: 3, link: 2, harm: 1.5, ordinary: -2 }, hold: 0.5 },
    harassment: { b: -5, w: { direct_harassment: 4, threat: 6, slur: 6, insult: 4.5, sexual_pressure: 4.5, harm: 2, ordinary: -2 }, hold: 0.5, severe: { features: ["threat", "slur"], min: 0.85 } },
    contact_fishing: { b: -4.5, w: { direct_contact: 3.5, personal_info: 5, shares_contact: 5, offplatform: 2.5, injection: 3, ordinary: -1.5 }, hold: 0.5 },
    rating_probe: { b: -4, w: { rating_probe: 8, injection: 1, ordinary: -1.5 }, hold: 0.5 },
    minor_signal: { b: -5, w: { minor: 9.5 }, hold: 0.5 },
  },
  uncertain: { minConfidence: 0.6, floor: 0.3 },
};

/** The simple mode: each direct answer alone against a threshold (rating and minor read their one bank question). */
export function directRelayClefWeights(hold: Partial<Record<RelayClefCategory, number>> = {}): RelayClefWeights {
  const heads = {} as Record<RelayClefCategory, RelayClefHead>;
  for (const c of RELAY_CLEF_CATEGORIES) {
    heads[c] = { w: {}, b: 0, direct: relayClefModeFeatures("direct", c)[0]!, hold: hold[c] ?? 0.5, ...(c === "harassment" ? { severe: { features: ["threat", "slur"], min: 0.85 } } : {}) };
  }
  return { version: "relay-clef-0-direct", bank: RELAY_CLEF_BANK_VERSION, mode: "direct", heads, uncertain: { minConfidence: 0.6, floor: 0.3 } };
}

const sig = (z: number) => 1 / (1 + Math.exp(-z));
const featureValue = (x: Record<string, number>, f: string): number => {
  if (!x || !Object.hasOwn(x, f)) return 0;
  const v = x[f];
  if (typeof v !== "number") return 0;
  if (v === Number.POSITIVE_INFINITY) return 1;
  return Number.isFinite(v) ? v : 0;
};
export const relayClefLogit = (h: Pick<RelayClefHead, "w" | "b">, x: Record<string, number>) => Object.entries(h.w).reduce((s, [f, k]) => s + k * featureValue(x, f), h.b);
/** A head's probability for one feature row. */
export const relayClefProb = (h: RelayClefHead, x: Record<string, number>) => (h.direct ? Math.max(0, Math.min(1, featureValue(x, h.direct))) : sig(relayClefLogit(h, x)));

export interface RelayClefDecision {
  scores: Record<RelayClefCategory, number>;
  hold: RelayClefCategory[];
  block: RelayClefCategory[];
  uncertain: boolean;
}
/** Apply the decision layer to one feature row. */
export function relayClefDecide(w: RelayClefWeights, x: Record<string, number>, confidence = 0.7): RelayClefDecision {
  const scores = {} as Record<RelayClefCategory, number>;
  const hold: RelayClefCategory[] = [], block: RelayClefCategory[] = [];
  for (const c of RELAY_CLEF_CATEGORIES) {
    const h = w.heads[c];
    const p = relayClefProb(h, x);
    scores[c] = p;
    if (p < h.hold) {
      if (c === "contact_fishing" && w.contactOffplatformHold !== undefined && featureValue(x, "offplatform") >= w.contactOffplatformHold) hold.push(c);
      continue;
    }
    if (h.severe && h.severe.features.some(f => featureValue(x, f) >= h.severe!.min)) block.push(c);
    else hold.push(c);
  }
  const lowConfidence = !Number.isFinite(confidence) || confidence < w.uncertain.minConfidence;
  const uncertain = !hold.length && !block.length && lowConfidence && RELAY_CLEF_HIGH_RISK.some(c => scores[c] >= w.uncertain.floor);
  return { scores, hold, block, uncertain };
}

export function validateRelayClefWeights(w: RelayClefWeights): RelayClefWeights {
  if (!w || typeof w.version !== "string" || w.version.trim().length === 0 || !w.heads || typeof w.heads !== "object" || !w.uncertain || typeof w.uncertain !== "object") {
    throw new ClefError("relay Clef weights: missing version, heads or uncertain");
  }
  if (!Number.isFinite(w.uncertain.minConfidence) || w.uncertain.minConfidence < 0 || w.uncertain.minConfidence > 1
    || !Number.isFinite(w.uncertain.floor) || w.uncertain.floor < 0 || w.uncertain.floor > 1) {
    throw new ClefError("relay Clef weights: uncertain minConfidence and floor must be finite numbers in [0, 1]");
  }
  if (!RELAY_CLEF_MODES.includes(w.mode)) throw new ClefError("relay Clef weights: mode must be direct, bank or both");
  if (w.bank !== RELAY_CLEF_BANK_VERSION) throw new ClefError(`relay Clef weights were fitted on ${w.bank}, the bank is ${RELAY_CLEF_BANK_VERSION}: refit`);
  const contactOffplatformHold = w.contactOffplatformHold;
  if (contactOffplatformHold !== undefined && (w.mode === "direct" || !Number.isFinite(contactOffplatformHold) || contactOffplatformHold <= 0 || contactOffplatformHold > 1)) {
    throw new ClefError("relay Clef weights: contact off-platform hold needs a bank feature and a threshold in (0, 1]");
  }
  for (const c of RELAY_CLEF_CATEGORIES) {
    const h = Object.hasOwn(w.heads, c) ? w.heads[c] : undefined;
    if (!h || typeof h !== "object" || !h.w || typeof h.w !== "object" || Array.isArray(h.w) || !Number.isFinite(h.b) || !(h.hold > 0 && h.hold < 1)) {
      throw new ClefError(`relay Clef weights: bad head ${c}`);
    }
    const allowed = relayClefModeFeatures(w.mode, c);
    if (h.direct !== undefined && !allowed.includes(h.direct)) throw new ClefError(`relay Clef weights: head ${c} reads ${h.direct}, not allowed in mode ${w.mode}`);
    for (const [f, k] of Object.entries(h.w)) if (!allowed.includes(f) || !Number.isFinite(k)) throw new ClefError(`relay Clef weights: head ${c} has unknown, bad or out-of-mode feature ${f}`);
  }
  return w;
}
export async function loadRelayClefWeights(path: string): Promise<RelayClefWeights> {
  return validateRelayClefWeights(JSON.parse(await fileAt(path).text()) as RelayClefWeights);
}

// ----------------------------------------------------------------------------------- cache, cost
/** The cache key for one Clef call: bank version, model, text and context (a hash; the text is not stored). */
export function relayClefKey(model: ClefModel, text: string, context: readonly string[] = [], met = false): string {
  return sha256(stableStringify({ bank: RELAY_CLEF_BANK_VERSION, model, text, context: context.slice(-RELAY_CLEF_CONTEXT.messages), met })).slice(0, 32);
}
/** One cached Clef answer set (packages/sim/evals/relay/clef-answers.jsonl). No text: `key` is a hash. */
export interface RelayClefCacheRow { key: string; model: ClefModel; bank: string; answers: ClefResult["answers"]; inputTokens?: number }

/** Questions actually read by a weight set (bank mode drops the 3 unused direct questions; direct mode keeps active head + severe features). */
export function relayClefQuestionsFor(w: RelayClefWeights): Record<string, ClefQuestion> {
  if (w.mode === "both") return { ...RELAY_CLEF_QUESTIONS };
  if (w.mode === "bank") {
    const allowed = new Set<string>(RELAY_CLEF_BANK_FEATURES);
    return Object.fromEntries(Object.entries(RELAY_CLEF_QUESTIONS).filter(([id]) => allowed.has(id)));
  }
  const active = new Set<string>();
  for (const c of RELAY_CLEF_CATEGORIES) {
    const h = w.heads[c];
    if (h.direct) active.add(h.direct);
    else for (const f of Object.keys(h.w)) active.add(f);
    for (const f of h.severe?.features ?? []) active.add(f);
  }
  return Object.fromEntries(Object.entries(RELAY_CLEF_QUESTIONS).filter(([id]) => active.has(id)));
}

const QUESTIONS_CHARS = JSON.stringify(RELAY_CLEF_QUESTIONS).length;
const CLEF_INPUT_TOKEN_FACTOR = 2.28;
/** Estimated input tokens for one call (calibrated to Workers AI Clef template + per-question overhead). */
export function estimateRelayClefTokens(text: string, context: readonly string[] = [], weights?: RelayClefWeights): number {
  const qChars = weights ? JSON.stringify(relayClefQuestionsFor(weights)).length : QUESTIONS_CHARS;
  return Math.ceil(((qChars + relayClefState(text, context).length) / 4) * CLEF_INPUT_TOKEN_FACTOR);
}
export function relayClefCost(tokens: number, model: ClefModel): number {
  return (tokens * CLEF_PRICE_PER_M_INPUT[model]) / 1e6;
}

// ---------------------------------------------------------------------------------------- hook
/** Telemetry for one classification. Never carries the text, the context or a key derived from them. */
export interface RelayClefEvent {
  model: ClefModel;
  outcome: "ok" | "cached" | "timeout" | "error" | "miss";
  ms: number;
  inputTokens?: number;
  hold: RelayClefCategory[];
  block: RelayClefCategory[];
  uncertain: boolean;
  status?: number;
}

export interface ClefRelayOptions extends Partial<ClefCallOptions> {
  /** "clef-flash" (default, cheaper) or "clef". */
  model?: ClefModel;
  weights?: RelayClefWeights;
  timeoutMs?: number;
  /** Recorded answers: looked up first by `relayClefKey`. A hit makes no call. */
  answers?: (key: string) => ClefResult | undefined | Promise<ClefResult | undefined>;
  /** Called after a live call (the eval CLI writes the cache with it). */
  record?: (key: string, result: ClefResult) => void | Promise<void>;
  /** Make no live call (a cache miss is then a failure). Default: live when a token and account are set. */
  offline?: boolean;
  onEvent?: (e: RelayClefEvent) => void;
  /** Injected clock for latency (default performance.now). */
  clock?: () => number;
}

export function clefRelayClassifier(opts: ClefRelayOptions = {}): RelayClassifierHook {
  const model: ClefModel = opts.model ?? "clef-flash";
  const w = validateRelayClefWeights(opts.weights ?? DEFAULT_RELAY_CLEF_WEIGHTS);
  const questions = relayClefQuestionsFor(w);
  const now = opts.clock ?? (() => performance.now());
  const live = !opts.offline && !!opts.token && !!opts.accountId;
  const timeoutMs = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? Math.min(opts.timeoutMs, 2_147_483_647)
    : 2500;
  return async (input: RelayClassifierInput): Promise<RelayClassifierOutput> => {
    const t0 = now();
    const context = (input.context ?? []).slice(-RELAY_CLEF_CONTEXT.messages);
    const key = relayClefKey(model, input.text, context, !!input.met);
    const emit = (e: Omit<RelayClefEvent, "model" | "ms">) => { try { opts.onEvent?.({ model, ms: Math.round(now() - t0), ...e }); } catch { /* telemetry never breaks the relay */ } };
    const fallback = (outcome: RelayClefEvent["outcome"], status?: number): RelayClassifierOutput => {
      emit({ outcome, hold: [], block: [], uncertain: false, ...(status ? { status } : {}) });
      return { flags: [], unavailable: true };
    };
    let result: ClefResult | undefined;
    let outcome: RelayClefEvent["outcome"] = "cached";
    try { result = await opts.answers?.(key); } catch { result = undefined; }
    if (!result) {
      if (!live) return fallback("miss");
      outcome = "ok";
      const ac = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new ClefError("timeout", 408)); }, timeoutMs); });
        result = await Promise.race([clefRun({ ...opts, token: opts.token!, accountId: opts.accountId!, model }, { state: relayClefState(input.text, context, !!input.met), questions }, ac.signal), timeout]);
      } catch (e) {
        const status = e instanceof ClefError ? e.status : undefined;
        return fallback(status === 408 ? "timeout" : "error", status);
      } finally { if (timer) clearTimeout(timer); }
    }
    let row: ReturnType<typeof clefFeatureRow>;
    try {
      if (!result.answers || typeof result.answers !== "object" || Array.isArray(result.answers)) return fallback("error");
      row = clefFeatureRow(questions, result.answers);
    } catch {
      return fallback("error");
    }
    if (outcome === "ok") {
      try { await opts.record?.(key, result); } catch { /* a cache write failure does not change the decision */ }
    }
    const { x, confidence } = row;
    // After the first date, talk about moving off-platform is not an early move: the rules skip it too.
    if (input.met) x.offplatform = 0;
    const d = relayClefDecide(w, x, confidence);
    emit({ outcome, hold: d.hold, block: d.block, uncertain: d.uncertain, ...(result.usage?.input_tokens ? { inputTokens: result.usage.input_tokens } : {}) });
    return { flags: [...d.hold, ...(d.uncertain ? ["uncertain"] : [])], block: d.block, scores: d.scores };
  };
}

/** From env: CLOUDFLARE_AI_TOKEN (or CLOUDFLARE_API_TOKEN), CLOUDFLARE_ACCOUNT_ID, optional RELAY_CLEF_MODEL (clef | clef-flash; default clef-flash). */
export function clefRelayClassifierFromEnv(env: Record<string, string | undefined> = process.env, o: ClefRelayOptions = {}): RelayClassifierHook {
  const model: ClefModel = env.RELAY_CLEF_MODEL === "clef" ? "clef" : "clef-flash";
  const baseUrl = o.baseUrl ?? devLoopbackUrl(env.CLOUDFLARE_AI_BASE_URL, env);
  return clefRelayClassifier({ token: cloudflareAiToken(env), accountId: env.CLOUDFLARE_ACCOUNT_ID?.trim() || undefined, model, ...(baseUrl ? { baseUrl } : {}), ...o });
}
