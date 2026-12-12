import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { ZeroTrustCiSpineRunner, type VerifierGateReport } from "../src/ci-spine/index.ts";

function verifier(overrides: Partial<VerifierGateReport> = {}): VerifierGateReport {
  return {
    verifierAgentId: "agent-verifier-1",
    independentTestPath: "packages/corporation/test/independent-verify.test.ts",
    independentAssertionsCount: 5,
    adversarialChecksPassed: true,
    gates: {
      check: true,
      specCheckGenerated: true,
      typecheck: true,
      sim: true,
      security: true,
      testIntegration: true,
      emulateAudit: true,
    },
    ...overrides,
  };
}

const author = {
  authorAgentId: "agent-author-1",
  topic: "running club calendar sync",
  summary: "Adults want recurring calendar invites",
  changedPaths: ["packages/engine/src/packs/network/vocabulary.ts"],
  diffSummary: "Add calendar invite serializer",
  reproTestPath: "packages/corporation/test/repro.test.ts",
};
const incidents = [
  { spanId: "span_1", errorClass: "Timeout", scrubbedMessage: "slow query", affectedRoute: "/api/x", uniqueAdultCount: 30 },
];

describe("CI spine verifier independence gates", () => {
  test("case-variant verifier, NaN assertions and ./ test path are refused", () => {
    const runner = new ZeroTrustCiSpineRunner({
      clock: new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0)),
      hostEnv: { NODE_ENV: "test" },
    });

    const sameAgent = runner.runIncidentToDraftPr({
      incidents,
      author,
      verifier: verifier({ verifierAgentId: "AGENT-AUTHOR-1" }),
    });
    expect(sameAgent.ok).toBe(false);
    if (!sameAgent.ok) expect(sameAgent.code).toBe("SAME_AGENT_ROLE_VIOLATION");

    for (const count of [Number.NaN, 0.5, Number.POSITIVE_INFINITY]) {
      const badCount = runner.runIncidentToDraftPr({
        incidents,
        author,
        verifier: verifier({ independentAssertionsCount: count }),
      });
      expect(badCount.ok).toBe(false);
      if (!badCount.ok) expect(badCount.code).toBe("VERIFIER_ASSERTIONS_INCOMPLETE");
    }

    const sameTest = runner.runIncidentToDraftPr({
      incidents,
      author,
      verifier: verifier({ independentTestPath: "./packages/corporation/test/repro.test.ts" }),
    });
    expect(sameTest.ok).toBe(false);
    if (!sameTest.ok) expect(sameTest.code).toBe("INDEPENDENT_VERIFIER_TEST_REQUIRED");
  });
});
