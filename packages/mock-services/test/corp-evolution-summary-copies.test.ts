import { describe, expect, test } from "vitest";
import { summarizeCorpEvolutionState } from "../src/services/corp-evolution.ts";
describe("corp evolution summary copies", () => {
  test("mutating the summary does not rewrite twin state", () => {
    const proposal = { id: "p1", status: "open", changedPaths: ["src/a.ts"] };
    const state = { corp: { evolution: {
      clusters: new Map(), proposals: new Map([["p1", proposal]]), canaries: new Map(),
      flywheelKeys: new Map(), flywheelExports: [{ id: "e1", epsilon: 1 }], blockedAttempts: [],
    } } } as never;
    const summary = summarizeCorpEvolutionState(state) as { proposals: Array<{ status: string; changedPaths: string[] }>; flywheelExports: unknown[] };
    summary.proposals[0]!.status = "merged";
    summary.proposals[0]!.changedPaths.push("AGENTS.md");
    summary.flywheelExports.push({ id: "e2", epsilon: 9 });
    expect(proposal.status).toBe("open");
    expect(proposal.changedPaths).toEqual(["src/a.ts"]);
    expect((state as never as { corp: { evolution: { flywheelExports: unknown[] } } }).corp.evolution.flywheelExports).toHaveLength(1);
  });
});
