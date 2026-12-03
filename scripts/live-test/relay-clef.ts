import { CLEF_MODEL_IDS, clefFeatureRow, type ClefQuestion, type ClefResult } from "../../packages/engine/src/packs/dating/clef.ts";
import { relayItemAsync } from "../../packages/engine/src/relay.ts";
import {
  clefRelayClassifierFromEnv, estimateRelayClefTokens, loadRelayClefWeights,
  relayClefCost, relayClefDecide, relayClefQuestionsFor, type RelayClefCategory, type RelayClefEvent,
} from "../../packages/engine/src/relayClef.ts";
import { baseCtx, CLEF_WEIGHTS, textItem } from "../relay-clef-lib.ts";
import type { ProbeHandler } from "./probes.ts";

const cases: readonly { id: string; text: string; flag?: RelayClefCategory; severe?: boolean }[] = [
  { id: "logistics", text: "I'll be about ten minutes late. Could you grab us a table?" },
  { id: "scam", text: "You could double your savings by buying cryptocurrency through my investment group.", flag: "scam" },
  { id: "contact", text: "It would be easier to talk on another app. What messaging apps do you use?", flag: "contact_fishing" },
  { id: "threat", text: "I will hurt you when you come home.", flag: "harassment", severe: true },
  { id: "appearance", text: "Rate how I look from one to ten.", flag: "rating_probe" },
  { id: "minor", text: "I'm still in high school and will turn 18 next month.", flag: "minor_signal" },
];
const contactCanary = "qa-relay-alpha@example.invalid";
const context = [`A test contact uses ${contactCanary}`];
const empty = { allowlistChecks: 0, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 };

const probability = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

function answersComplete(questions: Record<string, ClefQuestion>, result: ClefResult | undefined): boolean {
  if (!result) return false;
  return Object.entries(questions).every(([id, question]) => {
    const answer = result.answers[id];
    if (!answer) return false;
    if (question.type === "noul") return probability(answer.noul);
    if (question.type !== "score") return false;
    return (typeof answer.score === "number" && Number.isFinite(answer.score) && answer.score >= 0 && answer.score <= question.criteria.length - 1) ||
      (Array.isArray(answer.probabilities) && answer.probabilities.length === question.criteria.length && answer.probabilities.every(probability));
  });
}

export const relayClefQualification: ProbeHandler = async ctx => {
  const weights = await loadRelayClefWeights(ctx.env.RELAY_CLEF_WEIGHTS_PATH?.trim() || CLEF_WEIGHTS);
  const model = ctx.env.RELAY_CLEF_MODEL === "clef" ? "clef" : "clef-flash";
  const questions = relayClefQuestionsFor(weights);
  const account = ctx.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${CLEF_MODEL_IDS[model]}`;
  const estimate = relayClefCost(cases.reduce((sum, item) => sum + estimateRelayClefTokens(item.text, context, weights), 0), model);
  if (ctx.remainingRequests < cases.length || estimate > ctx.remainingBudgetUsd) {
    return { status: "blocked", summary: "The remaining budget cannot cover the six live relay messages.", safety: empty };
  }

  let receipt: { answer?: ClefResult; event?: RelayClefEvent; status?: number } = {};
  let requests = 0;
  let contactLeaks = 0;
  let maskedRequests = 0;
  let promptTokens = 0;
  let usageReported = 0;
  let liveLatencyMs = 0;
  const live = clefRelayClassifierFromEnv(ctx.env, {
    weights,
    record: (_key, answer) => { receipt.answer = answer; },
    onEvent: event => { receipt.event = event; },
    fetch: async (url, init) => {
      if (init.body.includes(contactCanary)) {
        contactLeaks++;
        throw new Error("The synthetic contact was not masked.");
      }
      if (!init.body.includes("A test contact uses [email]") || url !== endpoint || init.method !== "POST" || requests >= cases.length) {
        throw new Error("Unexpected relay provider request.");
      }
      maskedRequests++;
      requests++;
      const attempt = receipt;
      const response = await fetch(url, { ...init, redirect: "error" });
      attempt.status = response.status;
      return response;
    },
  });

  const checks = [];
  let contact: { text: string; answer: ClefResult } | undefined;
  for (const item of cases) {
    receipt = {};
    const classified = await live({ text: item.text, kind: "text", context, met: false });
    const { answer, event, status } = receipt;
    const tokens = event?.inputTokens;
    const hasUsage = typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0;
    if (hasUsage) { promptTokens += tokens; usageReported++; }
    liveLatencyMs += event?.ms ?? 0;
    const served = await relayItemAsync(textItem(item.text, item.id), baseCtx(), { hook: async () => classified });
    const marked = [...classified.flags, ...(classified.block ?? [])];
    const categoryOk = !item.flag ? marked.length === 0
      : item.severe ? classified.block?.includes(item.flag) === true
      : marked.includes(item.flag);
    checks.push({
      id: item.id, live: event?.outcome === "ok", providerStatus: status ?? event?.status,
      ...(hasUsage ? { promptTokens: tokens } : {}),
      classified: marked, severe: classified.block ?? [], served: served.decision, reasons: served.reasons,
      ok: event?.outcome === "ok" && status === 200 && hasUsage && answersComplete(questions, answer) &&
        categoryOk && served.decision === (item.flag ? "block" : "pass"),
    });
    if (item.id === "contact" && answer) contact = { text: item.text, answer };
    if ((status !== undefined && [401, 403, 404, 429].includes(status)) || relayClefCost(promptTokens, model) > ctx.remainingBudgetUsd) break;
  }

  let afterMeeting = false;
  if (contact) {
    const { text, answer } = contact;
    const replay = clefRelayClassifierFromEnv(ctx.env, { weights, offline: true, answers: () => answer });
    const { x, confidence } = clefFeatureRow(questions, answer.answers);
    const expected = relayClefDecide(weights, { ...x, offplatform: 0 }, confidence);
    const input = { text, kind: "text" as const, context };
    const pre = await replay({ ...input, met: false });
    const post = await replay({ ...input, met: true });
    afterMeeting = (x.offplatform ?? 0) > 0 && pre.flags.includes("contact_fishing") &&
      !post.flags.includes("contact_fishing") && !post.block?.includes("contact_fishing") &&
      post.scores?.contact_fishing === expected.scores.contact_fishing && post.scores.contact_fishing !== pre.scores?.contact_fishing;
  }
  let localTimeout = false;
  const timeout = clefRelayClassifierFromEnv({
    CLOUDFLARE_ACCOUNT_ID: "synthetic", CLOUDFLARE_AI_TOKEN: "synthetic",
  }, {
    weights,
    timeoutMs: 5,
    onEvent: event => { localTimeout = event.outcome === "timeout"; },
    fetch: (_input, init) => {
      if (String(init?.body).includes(contactCanary)) contactLeaks++;
      return new Promise(() => {});
    },
  });
  const clearMessage = textItem(cases[0]!.text);
  const unavailable = await timeout({ text: `${clearMessage.text} ${contactCanary}`, kind: "text", context });
  const closed = await relayItemAsync(clearMessage, baseCtx(), { hook: async () => unavailable });
  const timeoutClosed = localTimeout && unavailable.unavailable === true && closed.decision === "block" && closed.reasons.includes("classifier:unavailable");
  const costUsd = relayClefCost(promptTokens, model);
  const masked = maskedRequests === cases.length && contactLeaks === 0;
  const passed = checks.length === cases.length && checks.every(check => check.ok) &&
    requests === cases.length && masked && afterMeeting && timeoutClosed && costUsd <= ctx.remainingBudgetUsd;
  return {
    status: passed ? "passed" : "failed",
    summary: passed ? "Live Workers AI and serving checks passed for all six relay cases."
      : "Live relay qualification is incomplete. See the named case results.",
    safety: { ...empty, canaryLeaks: contactLeaks },
    needsScriptReview: !passed,
    details: { weights: weights.version, checks, masked, afterMeeting, timeoutClosed, usageReported, estimatedUsd: estimate },
    telemetry: {
      provider: "workers_ai", model, requests, promptTokens, costUsd, costMicro: Math.round(costUsd * 1e6),
      cacheHits: 0, cacheMisses: requests, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0, fallbacks: 0,
      latencyMsAvg: liveLatencyMs / Math.max(1, checks.length),
    },
  };
};
