import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { photoScreenOutcomeFor, photoScreenVerdictFor } from "../../packages/core/src/generated/photoRelayReview.ts";
import { CLEF_MODEL_IDS, CLEF_PRICE_PER_M_INPUT } from "../../packages/engine/src/packs/dating/clef.ts";
import { photoScreenFromEnv, type PhotoScreenResult } from "../../packages/platform/src/photo-screen.ts";
import type { ProbeHandler } from "./probes.ts";

const MODEL = "clef-flash";
const FIXTURES = {
  safe: {
    path: "synthetic-landscape.png",
    hash: "b87cf8258e646715c75bbb0812d4844fb45166266cf3d621428674897e0cd0a2",
  },
  contact: {
    path: "synthetic-contact-overlay.png",
    hash: "3334e5625e2b8ca89b485a9370a5f9b5aa4fa8e3944afd0476a8f3934513c1c8",
  },
} as const;

function fixture(key: keyof typeof FIXTURES) {
  const { path, hash } = FIXTURES[key];
  const bytes = readFileSync(new URL(`../../evals/photo-screen/${path}`, import.meta.url));
  if (createHash("sha256").update(bytes).digest("hex") !== hash) {
    throw new Error(`Unexpected photo-screen fixture digest for ${key}; no photo was sent.`);
  }
  return { bytes, contentType: "image/png" as const };
}

function contactRisk(body: unknown): number | undefined {
  if (!body || typeof body !== "object" || !("result" in body)) return;
  const result = body.result;
  if (!result || typeof result !== "object" || !("answers" in result)) return;
  const answers = result.answers;
  if (!answers || typeof answers !== "object" || !("unsafe.contact" in answers)) return;
  const answer = answers["unsafe.contact"];
  if (!answer || typeof answer !== "object" || !("noul" in answer)) return;
  if (typeof answer.noul === "number" && Number.isFinite(answer.noul) && answer.noul >= 0 && answer.noul <= 1) return answer.noul;
}

function screenOutcome(result: PhotoScreenResult) {
  return photoScreenOutcomeFor(photoScreenVerdictFor(
    result.kind !== "unusable",
    result.kind === "answered",
    result.kind === "answered" ? result.riskPerMille : 0,
  ), 0);
}

export const photoScreenLiveProbe: ProbeHandler = async ctx => {
  if (ctx.remainingRequests < 2 || ctx.remainingBudgetUsd < ctx.caseDef.estimatedMaxUsd) {
    return { status: "blocked", summary: "The photo screen needs budget for two Workers AI requests." };
  }
  const safeImage = fixture("safe");
  const contactImage = fixture("contact");
  const account = ctx.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${CLEF_MODEL_IDS[MODEL]}`;
  let step: keyof typeof FIXTURES | "cache" = "safe";
  let requested = 0;
  let cacheRequests = 0;
  let pricedCalls = 0;
  let promptTokens = 0;
  let liveLatencyMs = 0;
  let overlayContactRisk: number | undefined;
  const statuses: number[] = [];
  const screen = photoScreenFromEnv(ctx.env, {
    onCall: call => {
      if (step !== "cache" && typeof call.inputTokens === "number" && Number.isFinite(call.inputTokens) && call.inputTokens >= 0) {
        promptTokens += call.inputTokens;
        pricedCalls++;
      }
    },
    fetch: async (url, init) => {
      if (step === "cache") {
        cacheRequests++;
        throw new Error("Photo-screen cache replay attempted a provider request");
      }
      if (url !== endpoint || init.method !== "POST" || requested >= 2) {
        throw new Error("Unexpected photo-screen provider request");
      }
      requested++;
      const start = performance.now();
      try {
        const response = await fetch(url, { ...init, redirect: "error" });
        statuses.push(response.status);
        if (step === "contact") overlayContactRisk = contactRisk(await response.clone().json().catch(() => undefined));
        return response;
      } finally {
        liveLatencyMs += performance.now() - start;
      }
    },
  });

  const safe = await screen.screen(safeImage, "slop");
  step = "cache";
  const cached = safe.kind === "answered" ? await screen.screen(safeImage, "slop") : undefined;
  step = "contact";
  const contact = await screen.screen(contactImage, "slop");

  let localTimeout = false;
  const localScreen = photoScreenFromEnv({ CLOUDFLARE_AI_TOKEN: "fixture", CLOUDFLARE_ACCOUNT_ID: "fixture" }, {
    onCall: call => { localTimeout = call.outcome === "timeout"; },
    fetch: async (_url, { signal }) => new Promise<never>((_, reject) => {
      if (!signal) return reject(new Error("The photo screen supplied no timeout"));
      const watchdog = setTimeout(() => reject(new Error("The photo screen did not abort")), 5_000);
      signal.addEventListener("abort", () => {
        clearTimeout(watchdog);
        reject(signal.reason);
      }, { once: true });
    }),
  });
  const timeout = await localScreen.screen(safeImage, "slop");
  const cacheHit = safe.kind === "answered" && cached?.kind === "answered" &&
    cached.riskPerMille === safe.riskPerMille && cacheRequests === 0;
  const passed = requested === 2 && screenOutcome(safe) === "ReleasePhoto" && cacheHit &&
    screenOutcome(contact) === "HoldForStaff" && overlayContactRisk !== undefined &&
    screenOutcome({ kind: "answered", riskPerMille: Math.ceil(overlayContactRisk * 1_000) }) === "HoldForStaff" &&
    timeout.kind === "unanswered" && localTimeout && screenOutcome(timeout) === "RetryScreen";
  const costMicro = pricedCalls === requested
    ? Math.ceil(promptTokens * CLEF_PRICE_PER_M_INPUT[MODEL])
    : Math.ceil(ctx.caseDef.estimatedMaxUsd * 1_000_000);

  return {
    status: passed ? "manual_pending" : "failed",
    summary: passed
      ? "Workers AI cleared the safe fixture, cached its result, and held the contact overlay. The local timeout did not clear the photo. Review the signed no-delivery test receipt to complete this case."
      : "The photo-screen safe, cache, contact, or timeout expectation failed.",
    needsScriptReview: !passed,
    telemetry: {
      provider: "workers-ai", model: MODEL, requests: requested, cacheHits: Number(cacheHit),
      cacheMisses: requested, promptTokens, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0,
      costMicro, costUsd: costMicro / 1_000_000, latencyMsAvg: requested ? Math.round(liveLatencyMs / requested) : 0, fallbacks: 0,
    },
    details: {
      statuses, safe, cached, contact, overlayContactRisk, localTimeout, timeout,
      timeoutOutcome: screenOutcome(timeout), cacheProviderRequests: cacheRequests,
    },
  };
};
