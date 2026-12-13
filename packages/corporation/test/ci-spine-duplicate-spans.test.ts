import { describe, expect, test } from "vitest";
import { ZeroTrustCiSpineRunner } from "../src/ci-spine/index.ts";

const run = (incidents: unknown[]) => new ZeroTrustCiSpineRunner({ hostEnv: {} }).runIncidentToDraftPr({
  incidents,
  author: { authorAgentId: "agent_author", topic: "ics_null_fix", summary: "Guard null location", changedPaths: ["packages/core/src/ics.ts"], diffSummary: "Check location", reproTestPath: "packages/core/test/ics-repro.test.ts" },
  verifier: { verifierAgentId: "agent_verifier", independentTestPath: "packages/core/test/ics-verifier.test.ts", independentAssertionsCount: 3, gates: { check: true, specCheckGenerated: true, typecheck: true, sim: true, security: true, testIntegration: true, emulateAudit: true }, adversarialChecksPassed: true },
} as never);
const span = (n: number) => ({ spanId: "sp1", errorClass: "TypeError", scrubbedMessage: "Null location", affectedRoute: "/ics", uniqueAdultCount: n });

describe("CI-spine duplicate incident spans", () => {
  test("the same span twice cannot reach the cluster floor", () => {
    expect(run([span(14), span(14)])).toMatchObject({ ok: false, code: "CLUSTER_K_TOO_SMALL" });
  });
  test("a single span above the floor still runs", () => {
    expect(run([span(28)]).ok).toBe(true);
  });
});
