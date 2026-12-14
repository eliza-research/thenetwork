import { describe, expect, test } from "vitest";
import { ZeroTrustCiSpineRunner } from "../src/ci-spine/index.ts";

describe("corp-ci-cluster-nan-count", () => {
  test("corp-ci-cluster-nan-count", () => {
    const runner = new ZeroTrustCiSpineRunner({ clock: { now: () => 0 }, hostEnv: {} } as never); const res = runner.runIncidentToDraftPr({ incidents: [{ spanId: "s1", errorClass: "E", scrubbedMessage: "boom", affectedRoute: "/x", uniqueAdultCount: Number.NaN }], author: { authorAgentId: "agent1", proposalId: "p1", topic: "fix", summary: "fix", diffSummary: "fix", changedPaths: ["src/a.ts"], reproTestPath: "a.test.ts" }, verifier: { verifierAgentId: "agent2", independentTestPath: "b.test.ts", independentAssertionsCount: 1, adversarialChecksPassed: true } } as never); expect(res.ok).toBe(false); expect(res.ok === false ? res.reason : "").toContain("k=0"); expect(res.ok === false ? res.reason : "").not.toContain("NaN");
    const runner2 = new ZeroTrustCiSpineRunner({ clock: { now: () => 0 }, hostEnv: {} } as never); const res2 = runner2.runIncidentToDraftPr({ incidents: [], author: { authorAgentId: "agent1", reproTestPath: "a.test.ts" }, verifier: { verifierAgentId: "agent2", independentTestPath: "b.test.ts", independentAssertionsCount: 1, adversarialChecksPassed: true } } as never); expect(res2.ok).toBe(false);
  });
});
