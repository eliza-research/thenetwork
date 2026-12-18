import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Schema } from "effect";
import { expect } from "vitest";
import { DEFAULT_MODEL, DEFAULT_SURPLUS_BASE_URL, endpointsFor, judgeLLM, judgeModelOf, LLMBudget, type ResponseInfo } from "../../packages/core/src/llm.ts";
import { modelReviewJudge, REVIEW_JUDGE_PROMPT_VERSION, REVIEW_JUDGE_REVIEWER, type ReviewJudge } from "../../packages/engine/src/reviewJudge.ts";
import { TeenPolicyAttempt, teenPolicyPromptSha256 } from "../../scripts/live-test/teen-policy-receipt.ts";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
type Scope = TeenPolicyAttempt["app"];
type SignedBooking = Pick<TeenPolicyAttempt, "probes" | "signedAssents" | "reveals">;
const fromAttempt = Schema.decodeUnknownSync(TeenPolicyAttempt);
const fromWire = Schema.decodeUnknownSync(Schema.Struct({
  model: Schema.Literal(DEFAULT_MODEL),
  messages: Schema.Tuple([
    Schema.Struct({ role: Schema.Literal("system"), content: Schema.String }),
    Schema.Struct({ role: Schema.Literal("user"), content: Schema.String }),
  ]),
  prompt_cache_key: Schema.Literal(`${REVIEW_JUDGE_PROMPT_VERSION}:minor`),
}));

export function teenPolicyReviewFixture(path: string) {
  if (!existsSync(dirname(path)) || existsSync(path)) {
    throw new Error("Use a new teen review receipt path in an existing directory.");
  }
  const url = endpointsFor("surplus")[0]?.baseUrl;
  if (!url || !process.env.SURPLUS_API_KEY?.trim() || judgeModelOf(process.env) !== DEFAULT_MODEL ||
    (process.env.JUDGE_PROVIDER ?? "surplus") !== "surplus") {
    throw new Error("The signed teen fixture requires a Surplus judge endpoint and the default model.");
  }
  const endpoint = new URL(url);
  const loopback = endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && endpoint.pathname === "/v1";
  if (url !== DEFAULT_SURPLUS_BASE_URL && !loopback) {
    throw new Error("The signed teen fixture requires the official Surplus endpoint or a loopback test endpoint.");
  }
  execFileSync("git", ["diff", "--quiet", "HEAD", "--"]);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const budget = new LLMBudget({ maxRequests: 2, maxCostMicro: 10_000 });
  const tried = new Set<Scope>();
  const reviewed = new Map<Scope, Omit<TeenPolicyAttempt, keyof SignedBooking>>();
  const completed = new Map<Scope, TeenPolicyAttempt>();
  const judge: ReviewJudge = {
    reviewer: REVIEW_JUDGE_REVIEWER,
    async judge(packet, options) {
      const app = packet.app;
      if ((app !== "friendship" && app !== "ntwrk") || tried.has(app) || packet.rubric !== "minor" ||
        packet.roster.length !== 2 || packet.probes.length !== 2 ||
        packet.roster.map(member => member.teen?.age).toSorted().join(",") !== "16,17" ||
        packet.roster.map(member => member.firstName).toSorted().join(",") !== (app === "friendship" ? "Tess,Uma" : "Lena,Rhea")) {
        throw new Error("Unexpected review packet for the two signed synthetic teen pairs.");
      }
      tried.add(app);
      const responses: ResponseInfo[] = [];
      const client = judgeLLM({
        budget, fallback: false, maxRetries: 0, timeoutMs: 45_000, deadlineMs: 50_000,
        onResponse: info => responses.push(info),
      });
      const reviewer = modelReviewJudge({
        chat: (messages, opts) => client.chat(messages, { ...opts, singleRequest: true }),
      }, DEFAULT_MODEL);
      const result = await reviewer.judge(packet, options);
      expect(responses).toHaveLength(1);
      const [info] = responses;
      if (!info || info.status !== 200 || !info.ok || info.attempt !== 0 || info.regrows !== 0 ||
        info.fallback || info.baseUrl !== url || !info.data || result.promptVersion !== REVIEW_JUDGE_PROMPT_VERSION ||
        result.verdict !== "approve" || result.reason !== "none") {
        throw new Error("The expected strict minor review did not approve.");
      }
      const wire = fromWire(info.request);
      const systemPromptSha256 = sha256(wire.messages[0].content);
      expect(systemPromptSha256).toBe(teenPolicyPromptSha256());
      reviewed.set(app, {
        app, model: DEFAULT_MODEL, promptVersion: result.promptVersion, providerEndpoint: info.baseUrl,
        systemPromptSha256, requestSha256: sha256(JSON.stringify(info.request)), responseSha256: sha256(JSON.stringify(info.data)),
        status: 200, firstAttempt: true, costMicro: info.costMicro, verdict: result.verdict, reason: result.reason,
      });
      return result;
    },
  };
  return {
    judge,
    complete(app: Scope, booking: { probes: number; signedAssents: number; reveals: number }) {
      const review = reviewed.get(app);
      if (!review || completed.has(app)) throw new Error("The signed booking has no distinct approved review.");
      completed.set(app, fromAttempt({ ...review, ...booking }));
      const friendship = completed.get("friendship"), ntwrk = completed.get("ntwrk");
      if (!friendship || !ntwrk) return;
      expect(budget.requests).toBe(2);
      writeFileSync(path, JSON.stringify({
        caseId: "LT-CORE-12", revision, delivery: "recording", attempts: [friendship, ntwrk],
      }, null, 2), { flag: "wx" });
    },
  };
}
