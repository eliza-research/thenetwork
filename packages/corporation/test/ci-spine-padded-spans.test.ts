import { describe, expect, test } from "vitest";
import { ZeroTrustCiSpineRunner } from "../src/ci-spine/index.ts";
const run = (incidents: unknown[]) => new ZeroTrustCiSpineRunner({ hostEnv: {} }).runIncidentToDraftPr({
  incidents,
  author: { authorAgentId: "agent_author", topic: "ics_null_fix", summary: "Guard null location", changedPaths: ["packages/core/src/ics.ts"], diffSummary: "Check location", reproTestPath: "packages/core/test/ics-repro.test.ts" },
  verifier: { verifierAgentId: "agent_verifier", independentTestPath: "packages/core/test/ics-verifier.test.ts", independentAssertionsCount: 3, gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true }, adversarialChecksPassed: true },
} as never);
const span = (spanId: string, n: number) => ({ spanId, errorClass: "TypeError", scrubbedMessage: "Null location", affectedRoute: "/ics", uniqueAdultCount: n });
describe("CI-spine padded incident spans", () => {
  test("a padded twin of the same span cannot reach the cluster floor", () => {
    expect(run([span("sp1", 14), span(" sp1 ", 14)])).toMatchObject({ ok: false, code: "CLUSTER_K_TOO_SMALL" });
  });
  test("a non-finite count contributes zero instead of poisoning the cluster", () => {
    expect(run([span("sp1", Number.NaN), span("sp2", 28)]).ok).toBe(true);
  });
});
