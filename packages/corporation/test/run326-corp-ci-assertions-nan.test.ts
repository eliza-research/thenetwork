import { describe, expect, test } from "vitest";
import { ZeroTrustCiSpineRunner } from "../src/ci-spine/index.ts";

describe("corp-ci-assertions-nan", () => {
  test("corp-ci-assertions-nan", () => {
    const runner = new ZeroTrustCiSpineRunner(); const res = runner.runIncidentToDraftPr({ incidents: [], author: { authorAgentId: "a1", topic: "t", summary: "s", changedPaths: ["src/x.ts"], diffSummary: "d", reproTestPath: "test/a.test.ts" }, verifier: { verifierAgentId: "v1", independentTestPath: "test/v.test.ts", independentAssertionsCount: Number.NaN, adversarialChecksPassed: true } } as never); expect(res.ok).toBe(false); if (!res.ok) expect(res.code).toBe("VERIFIER_ASSERTIONS_INCOMPLETE");
    const runner2 = new ZeroTrustCiSpineRunner(); const res2 = runner2.runIncidentToDraftPr({ incidents: [], author: { authorAgentId: "a1", topic: "t", summary: "s", changedPaths: ["src/x.ts"], diffSummary: "d", reproTestPath: "test/a.test.ts" }, verifier: { verifierAgentId: "v1", independentTestPath: "test/v.test.ts", independentAssertionsCount: 0, adversarialChecksPassed: true } } as never); expect(res2.ok).toBe(false); if (!res2.ok) expect(res2.code).toBe("VERIFIER_ASSERTIONS_INCOMPLETE");
  });
});
