import { describe, expect, test } from "vitest";
import { createEmptyState, recordCaseResult } from "./state.ts";
import type { CaseDefinition } from "./types.ts";

const def = { id: "LT-TEST-01", probeKey: "manual_checklist_probe", suite: "core", phase: 0, mode: "MANUAL" } as unknown as CaseDefinition;

describe("recorded case deltas", () => {
  test("an unreadable delta does not poison the budget totals", () => {
    const state = createEmptyState({}, new Date(0));
    const cp = recordCaseResult(state, def, { status: "passed", costUsdDelta: Number.NaN, requestsDelta: Number.POSITIVE_INFINITY, tokensDelta: Number.NaN }, new Date(0));
    expect(cp.costUsd).toBe(0);
    expect(cp.requests).toBe(0);
    expect(cp.tokens).toBe(0);
    expect(state.budget.spentUsd).toBe(0);
    expect(state.budget.requests).toBe(0);
  });
  test("a readable delta still accumulates", () => {
    const state = createEmptyState({}, new Date(0));
    const cp = recordCaseResult(state, def, { status: "passed", costUsdDelta: 0.5, requestsDelta: 2, tokensDelta: 10 }, new Date(0));
    expect(cp.costUsd).toBe(0.5);
    expect(state.budget.spentUsd).toBe(0.5);
    expect(state.budget.requests).toBe(2);
  });
});
