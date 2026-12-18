import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyAffectedPaths, evaluateCiTierGuard, extractRuntimeConfigDiffsFromPatch,
  normalizeRepoPath, verifyCodeownersCoverage,
} from "./ci-tier-guard.ts";

describe("CI review requirements", () => {
  it("normalizes path traversal tricks (.., backslashes, double percent-encoding, null bytes) and classifies runtime behavioral configs as Tier2Protected", () => {
    const traversalTargets = [
      "packages/core/src/../src/policy.ts",
      "apps\\observatory\\..\\..\\spec\\lock.json",
      "apps/foo/%2e%2e/%2e%2e/packages/core/src/guard.ts",
      "apps/foo/%252e%252e/%252e%252e/.github/workflows/ci.yml",
      "../../../etc/passwd",
      "packages/core/src/ics.ts\0.txt",
    ];
    for (const target of traversalTargets) {
      const cls = classifyAffectedPaths([target]);
      expect(cls.tier, `Expected traversal target '${target}' to fail closed as Tier2Protected`).toBe("Tier2Protected");
      expect(cls.autoMergeAllowed).toBe(false);
    }

    expect(normalizeRepoPath("apps\\observatory\\..\\..\\spec\\lock.json")).toEqual({
      normalized: "spec/lock.json",
      traversalEscape: false,
    });
    expect(normalizeRepoPath("../../../etc/passwd").traversalEscape).toBe(true);

    // Runtime behavioral configs: prompts, matching weights, bandit priors, sim thresholds, spec/lock.json
    const runtimeConfigPaths = [
      "prompts/review-judge.txt",
      "weights/clef-weights.json",
      "packages/sim/run.ts",
      "packages/mcp/src/tools.ts",
      "spec/lock.json",
      ".github/CODEOWNERS",
    ];
    for (const p of runtimeConfigPaths) {
      const cls = classifyAffectedPaths([p]);
      expect(cls.tier, `Expected runtime config '${p}' to be Tier2Protected`).toBe("Tier2Protected");
      expect(cls.requiredApprovals).toBe(2);
      expect(cls.requiredCanarySoakHours).toBe(72);
    }

    // Check each destination separately. A stronger path in a combined diff can mask a regression.
    for (const [path, pathClass] of [
      ["packages/platform/src/pg-store.ts", "ConsentOrLeak"],
      ["packages/core/src/model-output-guard.ts", "ConsentOrLeak"],
      ["packages/sim/clef-fit.ts", "PromptOrWeights"],
    ] as const) {
      expect(classifyAffectedPaths([path]), path).toMatchObject({
        pathClass, tier: "Tier2Protected", requiredApprovals: 2, requiredCanarySoakHours: 72,
      });
    }

    // "age" inside page/agent/package/message/manager is not an age-policy path.
    for (const [path, pathClass] of [
      ["package.json", "CiOrLockfile"],
      ["apps/site/src/LandingPage.tsx", "RoutineFeature"],
      ["packages/core/src/generated/agentSignup.ts", "RoutineFeature"],
      ["packages/ui/src/components/MessagesButton.tsx", "RoutineFeature"],
      ["packages/network/src/venue-manager.ts", "RoutineFeature"],
      ["spec/memberAge.md", "AgePolicy"],
      ["packages/platform/src/age-assurance.ts", "AgePolicy"],
      ["packages/core/src/generated/teenIntroSwitch.ts", "AgePolicy"],
      ["packages/sim/scenarios/minor-joins-single-player.json", "AgePolicy"],
    ] as const) {
      expect(classifyAffectedPaths([path]), path).toMatchObject({ pathClass });
    }

    // Tier 0 telemetry vs Tier 1 routine feature
    const tier0 = classifyAffectedPaths(["packages/core/src/telemetry.ts"]);
    expect(tier0.tier).toBe("Tier0DraftFix");
    expect(tier0.requiredApprovals).toBe(1);
    expect(tier0.requiredCanarySoakHours).toBe(24);
    expect(tier0.autoMergeAllowed).toBe(false);

    const tier1 = classifyAffectedPaths(["packages/core/src/ics.ts"]);
    expect(tier1.tier).toBe("Tier1Routine");
    expect(tier1.requiredApprovals).toBe(1);
    expect(tier1.requiredCanarySoakHours).toBe(48);
    expect(tier1.autoMergeAllowed).toBe(false);

    // Inline unified diff behavioral config detection inside a routine file
    const sampleDiff = [
      "+++ b/packages/engine/src/helper.ts",
      "-const MATCH_WEIGHTS = { fit: 0.7 };",
      "+const MATCH_WEIGHTS = { fit: 0.2 };",
    ].join("\n");
    const extracted = extractRuntimeConfigDiffsFromPatch(sampleDiff, ["packages/engine/src/helper.ts"]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.kind).toBe("matching_weight");

    const codeowners = readFileSync(resolve(process.cwd(), ".github/CODEOWNERS"), "utf8");
    expect(verifyCodeownersCoverage(codeowners).ok).toBe(true);

    // Autonomous non-draft PR touching matching weights blocked without 2-of-N + T&S signoff
    const blockedGuard = evaluateCiTierGuard({
      changedPaths: ["packages/engine/src/helper.ts"],
      diffText: sampleDiff,
      isAutonomousPr: true,
      isDraftPr: false,
      humanApprovals: 1,
      tsOfficerApproved: true,
      codeownersContent: codeowners,
    });
    expect(blockedGuard.ok).toBe(false);
    expect(blockedGuard.code).toBe("TIER2_DUAL_SIGNOFF_REQUIRED");

    // Draft PR allowed to open for human review
    const draftGuard = evaluateCiTierGuard({
      changedPaths: ["packages/engine/src/helper.ts"],
      diffText: sampleDiff,
      isAutonomousPr: true,
      isDraftPr: true,
      humanApprovals: 0,
      codeownersContent: codeowners,
    });
    expect(draftGuard.ok).toBe(true);
    expect(draftGuard.tier).toBe("Tier2Protected");
  });
});
