import { describe, expect, test } from "vitest";
import { ZeroTrustCiSpineRunner } from "../src/ci-spine/index.ts";

describe("corp-ci-author-verifier-case", () => {
  test("corp-ci-author-verifier-case", () => {
    const runner = new ZeroTrustCiSpineRunner({ clock: { now: () => 0 }, hostEnv: {} } as never); const res = runner.runIncidentToDraftPr({ incidents: [], author: { authorAgentId: "Agent1" }, verifier: { verifierAgentId: "agent1" } } as never); expect(res.ok).toBe(false); if (!res.ok) expect(res.code).toBe("SAME_AGENT_ROLE_VIOLATION");
    const runner2 = new ZeroTrustCiSpineRunner({ clock: { now: () => 0 }, hostEnv: {} } as never); const res2 = runner2.runIncidentToDraftPr({ incidents: [], author: { authorAgentId: "agent1", reproTestPath: "a.test.ts" }, verifier: { verifierAgentId: "agent2", independentTestPath: "b.test.ts", independentAssertionsCount: 1, adversarialChecksPassed: true } } as never); expect(res2.ok).toBe(false); if (!res2.ok) expect(res2.code).toBe("EMPTY_INCIDENTS");
  });
});
