import type { City, MemberId, ScoreComponents } from "@thenetwork/core";
import { emptySearchTally, type EngineProposal, type MatchingRunLog, type SearchOutcome, type SearchTally } from "@thenetwork/engine";

export interface EngineRunSummary {
  id: string; at: number; city?: City; engineVersion: string; proposals: number; wallMs: number;
  shadow?: boolean;
  /** Matching pass 2 counts, without private prompts or verdict text. */
  matchingJudge?: { model?: string; calls: number; failures: number; verdicts: number; selected: number; judged: number };
  funnel: {
    generated: number; passedHardFilters: number; deduped: number; eligible: number; belowThreshold: number;
    budgetSkips: number; selected: number; exploration: number; dealbreakers: number;
  };
  byGenerator: Record<string, number>;
  proposalsByGenerator: Record<string, number>;
  rejectedBy: Record<string, number>;
  memberFunnel: Record<string, number>;
  fairness: { gini: number; top10Share: number; zeroExposureShare: number; newcomerCoverage: number; viableCoverage: number; lorenz: number[]; membersWithProposal: number; eligibleMembers: number };
  emptyStates: number;
  emptyStatesByReason: Record<string, number>;
  /** The bounded candidate search totals (spec/candidateSearch.md); zero when no search ran. */
  search: SearchTally;
  searchOutcomes: SearchOutcome[];
  timingsMs: Record<string, number>;
  /** Highest-scoring configurations considered (selected or not), for "why did the alternatives lose". */
  top: { key: string; generator: string; participants: MemberId[]; score: number; eligible: boolean; reason?: string; selected: boolean; components: ScoreComponents }[];
  proposalIds: string[];
}

const TOP_N = 30;

export function summarizeRun(log: MatchingRunLog, proposals: EngineProposal[], opts: { at: number; city?: City; wallMs: number; shadow?: boolean }): EngineRunSummary {
  const f = log.funnel;
  // A configuration is one generator's candidate for a participant set: another generator's
  // candidate for the same people is a different configuration that lost, not a selected one.
  const chosenKey = (generator: string, participants: readonly string[]) =>
    JSON.stringify([generator, [...participants].sort()]);
  const chosen = new Set(proposals.map(p => chosenKey(p.generator, p.participants)));
  const top = [...log.scored].sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1)).slice(0, TOP_N).map(s => ({
    key: s.key, generator: s.generator, participants: s.participants as MemberId[], score: s.score, eligible: s.eligible,
    reason: s.reason, selected: chosen.has(chosenKey(s.generator, s.participants)), components: s.components,
  }));
  const emptyStatesByReason: Record<string, number> = {};
  for (const e of log.emptyStates) emptyStatesByReason[e.reason] = (emptyStatesByReason[e.reason] ?? 0) + 1;
  const fair = log.fairness;
  return {
    id: `${opts.shadow ? "shadow-" : ""}${log.runId}${opts.city ? `-${opts.city}` : ""}`, at: opts.at, city: opts.city, engineVersion: log.engineVersion,
    proposals: proposals.length, wallMs: opts.wallMs, shadow: opts.shadow,
    matchingJudge: { model: log.judgeModel, calls: log.judge.calls, failures: log.judge.failures,
      verdicts: log.judge.verdicts.filter(v => v.verdict !== null).length,
      selected: proposals.length, judged: proposals.filter(p => p.judged).length },
    funnel: {
      generated: f.generated, passedHardFilters: f.passedHardFilters, deduped: f.deduped, eligible: f.eligible,
      belowThreshold: f.belowThreshold, budgetSkips: f.budgetSkips, selected: f.selected, exploration: f.exploration, dealbreakers: f.dealbreakers,
    },
    byGenerator: { ...f.byGenerator }, proposalsByGenerator: { ...log.proposalsByGenerator }, rejectedBy: { ...f.rejectedBy },
    memberFunnel: { ...f.memberFunnel },
    fairness: {
      gini: fair.gini, top10Share: fair.top10Share, zeroExposureShare: fair.zeroExposureShare, newcomerCoverage: fair.newcomerCoverage,
      viableCoverage: fair.viableCoverage, lorenz: [...fair.lorenz], membersWithProposal: fair.membersWithProposal, eligibleMembers: fair.eligibleMembers,
    },
    emptyStates: log.emptyStates.length, emptyStatesByReason, search: log.search ?? emptySearchTally, searchOutcomes: (log.searchOutcomes ?? []).map(o => ({ ...o })), timingsMs: { ...log.timingsMs }, top,
    proposalIds: proposals.map(p => p.id),
  };
}

export type StoredRunSummary = Omit<EngineRunSummary, "search" | "searchOutcomes"> & Partial<Pick<EngineRunSummary, "search" | "searchOutcomes">>;

export const storedRunSummary = (stored: StoredRunSummary): EngineRunSummary =>
  ({ ...stored, search: { ...emptySearchTally, ...stored.search }, searchOutcomes: stored.searchOutcomes ?? [] });
