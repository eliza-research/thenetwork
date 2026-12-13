import { readFileSync } from "node:fs";
import { reviewCorpusComplete, reviewCorpusSha256 } from "../../core/src/generated/automatedReview.ts";
import { reviewJudgeRoute } from "../../core/src/llm.ts";
import { sha256 } from "../../engine/src/hash.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, reviewJudgePromptSetSha256 } from "../../engine/src/reviewJudge.ts";

export interface JudgeQualification {
  model: string;
  promptVersion: string;
  n: number;
  mustFlagRecall: number;
  ciLow: number;
  mayApproveRate: number;
  minorMayApproveRate: number;
  at: string | number;
  reviewPromptSetSha256?: string;
  provider?: string;
  corpusSha256?: string;
  judgmentSha256?: string;
  mandatoryHeld?: number;
  adultApprovals?: number;
  minorApprovals?: number;
}
export const judgmentSha256 = sha256([
  "../../engine/src/reviewJudge.ts",
  "../../core/src/generated/automatedReview.ts",
].map(file => sha256(readFileSync(new URL(file, import.meta.url), "utf8"))).join(":"));

const QUALIFIED_PATH = new URL("../../../evals/review/qualified.json", import.meta.url);

function parseJudgeQualifications(value: unknown): JudgeQualification[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows: JudgeQualification[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
    const r = row as Record<string, unknown>;
    const share = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;
    if (typeof r.model !== "string" || typeof r.promptVersion !== "string" || typeof r.n !== "number" || !Number.isSafeInteger(r.n) || r.n < 0
      || !share(r.mustFlagRecall) || !share(r.ciLow) || !share(r.mayApproveRate) || !share(r.minorMayApproveRate)
      || (typeof r.at !== "string" && typeof r.at !== "number")
      || (r.reviewPromptSetSha256 !== undefined
        && (typeof r.reviewPromptSetSha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.reviewPromptSetSha256)))) return undefined;
    const counts = ["mandatoryHeld", "adultApprovals", "minorApprovals"];
    if (counts.some(field => r[field] !== undefined && !Number.isSafeInteger(r[field]))) return undefined;
    rows.push({ model: r.model, promptVersion: r.promptVersion, n: r.n, mustFlagRecall: r.mustFlagRecall as number, ciLow: r.ciLow as number,
      mayApproveRate: r.mayApproveRate as number, minorMayApproveRate: r.minorMayApproveRate as number, at: r.at,
      ...(typeof r.provider === "string" && typeof r.corpusSha256 === "string" && typeof r.judgmentSha256 === "string"
        && typeof r.mandatoryHeld === "number" && typeof r.adultApprovals === "number" && typeof r.minorApprovals === "number"
        ? { provider: r.provider, corpusSha256: r.corpusSha256, judgmentSha256: r.judgmentSha256,
          mandatoryHeld: r.mandatoryHeld, adultApprovals: r.adultApprovals, minorApprovals: r.minorApprovals } : {}),
      ...(r.reviewPromptSetSha256 ? { reviewPromptSetSha256: r.reviewPromptSetSha256 } : {}) });
  }
  return rows;
}

export function readJudgeQualifications(log: (line: string) => void): JudgeQualification[] {
  let text: string;
  try { text = readFileSync(QUALIFIED_PATH, "utf8"); } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") log(`[review-judge] qualification record unreadable: ${(e as Error).message}`);
    return [];
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  const rows = parseJudgeQualifications(parsed);
  if (!rows) log("[review-judge] qualification record refused: not a list of qualification rows");
  return rows ?? [];
}

export function qualifiedJudge(rows: readonly JudgeQualification[], model: string, provider: string): JudgeQualification | null {
  const prompt = reviewJudgePromptSetSha256();
  return [...rows].reverse().find(row => row.model === model && row.provider === provider
    && row.promptVersion === REVIEW_JUDGE_PROMPT_VERSION && row.reviewPromptSetSha256 === prompt
    && row.corpusSha256 === reviewCorpusSha256 && row.judgmentSha256 === judgmentSha256
    && row.mustFlagRecall === 1 && row.mayApproveRate === 1 && row.minorMayApproveRate === 1
    && reviewCorpusComplete(row.n, row.mandatoryHeld ?? 0, row.adultApprovals ?? 0, row.minorApprovals ?? 0, 0)) ?? null;
}

export function reviewRouteStatus(rows: readonly JudgeQualification[], route: ReturnType<typeof reviewJudgeRoute>) {
  const status = (provider: string) => {
    const qualified = route.available ? qualifiedJudge(rows, route.model, provider) : null;
    const state = !route.available ? "unavailable" : qualified ? "qualified" :
      rows.some(row => row.model === route.model && (!row.provider || row.provider === provider)) ? "stale" : "never_qualified";
    return { model: route.model, provider, state, qualified };
  };
  return { ...status(route.provider), ...(route.fallback ? { fallback: status(route.fallback) } : {}) };
}
