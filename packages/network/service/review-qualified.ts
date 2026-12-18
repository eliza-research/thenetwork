import { readFileSync } from "node:fs";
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
}
const QUALIFIED_PATH = new URL("./qualified.json", import.meta.url);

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
    rows.push({ model: r.model, promptVersion: r.promptVersion, n: r.n, mustFlagRecall: r.mustFlagRecall as number, ciLow: r.ciLow as number,
      mayApproveRate: r.mayApproveRate as number, minorMayApproveRate: r.minorMayApproveRate as number, at: r.at,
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

export function qualifiedJudge(rows: readonly JudgeQualification[], model: string): JudgeQualification | null {
  // The newest qualification is the one with the latest `at`, not whichever
  // row happens to sit last in the file: an older row appended after a newer
  // one (a re-run pasted in, a merge reordering rows) must not silently
  // reinstate stale recall/approval rates. Ties keep the later row first,
  // and a row whose `at` does not parse sorts as oldest.
  const atMs = (row: JudgeQualification): number => {
    const ms = typeof row.at === "number" ? row.at : Date.parse(row.at);
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };
  const candidates = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.model === model && row.promptVersion === REVIEW_JUDGE_PROMPT_VERSION)
    .sort((a, b) => atMs(b.row) - atMs(a.row) || b.index - a.index)
    .map(({ row }) => row);
  if (!candidates.some(row => row.reviewPromptSetSha256 !== undefined)) return candidates[0] ?? null;
  const servedPromptSet = reviewJudgePromptSetSha256();
  return candidates.find(row => row.reviewPromptSetSha256 === servedPromptSet) ?? null;
}
