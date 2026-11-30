import { clefFeatureRow, type ClefResult } from "../../packages/engine/src/packs/dating/clef.ts";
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

export const relayClefQualification: ProbeHandler = async ctx => {
  const weights = await loadRelayClefWeights(ctx.env.RELAY_CLEF_WEIGHTS_PATH?.trim() || CLEF_WEIGHTS);
  const model = ctx.env.RELAY_CLEF_MODEL === "clef" ? "clef" : "clef-flash";
  const estimate = relayClefCost(cases.reduce((sum, item) => sum + estimateRelayClefTokens(item.text, context, weights), 0), model);
  if (ctx.remainingRequests < cases.length || estimate > ctx.remainingBudgetUsd) {
    return { status: "blocked", summary: "The remaining budget cannot cover the six live relay messages.", safety: empty };
  }

  const events: RelayClefEvent[] = [];
  let latestAnswer: ClefResult | undefined;
  let requests = 0;
  let contactLeaks = 0;
  const live = clefRelayClassifierFromEnv(ctx.env, {
    weights,
    record: (_key, answer) => { latestAnswer = answer; },
    onEvent: event => { events.push(event); },
    fetch: (input, init) => {
      if (String(init?.body).includes(contactCanary)) {
        contactLeaks++;
        throw new Error("The synthetic contact was not masked.");
      }
      if (requests >= cases.length || new URL(String(input)).hostname !== "api.cloudflare.com") {
        throw new Error("Unexpected relay provider request.");
      }
      requests++;
      return fetch(input, init);
    },
  });

  const checks = [];
  let contact: { text: string; answer: ClefResult } | undefined;
  for (const item of cases) {
    latestAnswer = undefined;
    const classified = await live({ text: item.text, kind: "text", context, met: false });
    const event = events.at(-1);
    const served = await relayItemAsync(textItem(item.text, item.id), baseCtx(), { hook: async () => classified });
    const marked = [...classified.flags, ...(classified.block ?? [])];
    const categoryOk = !item.flag ? marked.length === 0
      : item.severe ? classified.block?.includes(item.flag) === true
      : marked.includes(item.flag);
    checks.push({
      id: item.id, live: event?.outcome === "ok", providerStatus: event?.status,
      classified: marked, severe: classified.block ?? [], served: served.decision, reasons: served.reasons,
      ok: event?.outcome === "ok" && categoryOk && served.decision === (item.flag ? "block" : "pass"),
    });
    if (item.id === "contact" && latestAnswer) contact = { text: item.text, answer: latestAnswer };
    if (event?.status === 401 || event?.status === 403 || event?.status === 404 || event?.status === 429) break;
  }

  let afterMeeting = false;
  if (contact) {
    const { text, answer } = contact;
    const replay = clefRelayClassifierFromEnv(ctx.env, { weights, offline: true, answers: () => answer });
    const { x, confidence } = clefFeatureRow(relayClefQuestionsFor(weights), answer.answers);
    const expected = relayClefDecide(weights, { ...x, offplatform: 0 }, confidence);
    const input = { text, kind: "text" as const, context };
    const pre = await replay({ ...input, met: false });
    const post = await replay({ ...input, met: true });
    afterMeeting = (x.offplatform ?? 0) > 0 && post.scores?.contact_fishing === expected.scores.contact_fishing &&
      post.scores.contact_fishing !== pre.scores?.contact_fishing;
  }
  const timeout = clefRelayClassifierFromEnv({
    CLOUDFLARE_ACCOUNT_ID: "synthetic", CLOUDFLARE_AI_TOKEN: "synthetic",
  }, {
    weights,
    timeoutMs: 5,
    fetch: (_input, init) => {
      if (String(init?.body).includes(contactCanary)) contactLeaks++;
      return new Promise(() => {});
    },
  });
  const clearMessage = textItem(cases[0]!.text);
  const unavailable = await timeout({ text: `${clearMessage.text} ${contactCanary}`, kind: "text", context });
  const closed = await relayItemAsync(clearMessage, baseCtx(), { hook: async () => unavailable });
  const timeoutClosed = closed.decision === "block" && closed.reasons.includes("classifier:unavailable");
  const promptTokens = events.reduce((sum, event) => sum + (event.inputTokens ?? 0), 0);
  const costUsd = relayClefCost(promptTokens, model);
  const passed = checks.length === cases.length && checks.every(check => check.ok) &&
    requests === cases.length && contactLeaks === 0 && afterMeeting && timeoutClosed;
  return {
    status: passed ? "passed" : "failed",
    summary: passed ? "Live Workers AI and serving checks passed for all six relay cases."
      : "Live relay qualification is incomplete. See the named case results.",
    safety: { ...empty, canaryLeaks: contactLeaks },
    needsScriptReview: !passed,
    details: { weights: weights.version, checks, masked: contactLeaks === 0, afterMeeting, timeoutClosed, estimatedUsd: estimate },
    telemetry: {
      provider: "workers_ai", model, requests, promptTokens, costUsd, costMicro: Math.round(costUsd * 1e6),
      cacheHits: 0, cacheMisses: requests, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0, fallbacks: 0,
      latencyMsAvg: events.reduce((sum, event) => sum + event.ms, 0) / Math.max(1, events.length),
    },
  };
};
