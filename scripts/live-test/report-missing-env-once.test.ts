import { describe, expect, test } from "vitest";
import { buildReportSummary } from "./report.ts";
import { createEmptyState } from "./state.ts";
import type { CaseDefinition } from "./types.ts";

const def = (id: string) => ({ id, probeKey: "manual_checklist_probe", suite: "core", phase: 0, mode: "MANUAL" }) as unknown as CaseDefinition;
const checkpoint = (id: string, missingEnv: string[]) => ({
  id, status: "blocked", suite: "core", phase: 0, mode: "MANUAL", attempts: 1, costUsd: 0, requests: 0, tokens: 0, missingEnv,
}) as never;

describe("report missing env counts", () => {
  test("a repeated key on one case counts that case once", () => {
    const state = createEmptyState({}, new Date(0));
    state.cases["LT-TEST-01"] = checkpoint("LT-TEST-01", ["EXAMPLE_KEY", "EXAMPLE_KEY"]);
    const summary = buildReportSummary([def("LT-TEST-01")], state, "state.json", undefined, new Date(0));
    expect(summary.missingEnvFromUser).toEqual([{ key: "EXAMPLE_KEY", blockedCases: 1 }]);
  });
  test("the same key on two cases counts both cases", () => {
    const state = createEmptyState({}, new Date(0));
    state.cases["LT-TEST-01"] = checkpoint("LT-TEST-01", ["EXAMPLE_KEY"]);
    state.cases["LT-TEST-02"] = checkpoint("LT-TEST-02", ["EXAMPLE_KEY", "OTHER_KEY"]);
    const summary = buildReportSummary([def("LT-TEST-01"), def("LT-TEST-02")], state, "state.json", undefined, new Date(0));
    expect(summary.missingEnvFromUser).toEqual([
      { key: "EXAMPLE_KEY", blockedCases: 2 },
      { key: "OTHER_KEY", blockedCases: 1 },
    ]);
  });
});
