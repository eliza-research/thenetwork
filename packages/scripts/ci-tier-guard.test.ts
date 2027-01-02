import { describe, expect, it } from "vitest";
import {
  classifyAffectedPaths, extractRuntimeConfigDiffsFromPatch,
  normalizeRepoPath,
} from "./ci-tier-guard.ts";

describe("CI change classification", () => {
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
    expect(normalizeRepoPath("/etc/passwd")).toEqual({
      normalized: "etc/passwd",
      traversalEscape: true,
    });
    expect(normalizeRepoPath("//etc/passwd").traversalEscape).toBe(true);
    expect(normalizeRepoPath("%2fetc/passwd").traversalEscape).toBe(true);
    // Multiply-encoded absolute paths decode until stable, not for 3 rounds.
    expect(normalizeRepoPath("%2525252fetc/passwd")).toEqual({
      normalized: "etc/passwd",
      traversalEscape: true,
    });
    expect(normalizeRepoPath("%2525255cetc\\passwd").traversalEscape).toBe(true);
    // Encoding nested past the round cap fails closed.
    expect(normalizeRepoPath(`%${"25".repeat(11)}2fetc/passwd`).traversalEscape).toBe(true);
    expect(normalizeRepoPath("etc/passwd").traversalEscape).toBe(false);
    expect(classifyAffectedPaths(["/etc/passwd"]).tier).toBe("Tier2Protected");

    const runtimeConfigPaths = [
      "prompts/review-judge.txt",
      "weights/clef-weights.json",
      "packages/sim/run.ts",
      "packages/mcp/src/tools.ts",
      "spec/lock.json",
      ".github/workflows/ci.yml",
    ];
    for (const p of runtimeConfigPaths) {
      const cls = classifyAffectedPaths([p]);
      expect(cls.tier, `Expected runtime config '${p}' to be Tier2Protected`).toBe("Tier2Protected");
      expect(cls.requiredCanarySoakHours).toBe(72);
    }

    for (const [path, pathClass] of [
      ["packages/platform/src/pg-store.ts", "ConsentOrLeak"],
      ["packages/core/src/model-output-guard.ts", "ConsentOrLeak"],
      ["packages/sim/clef-fit.ts", "PromptOrWeights"],
    ] as const) {
      expect(classifyAffectedPaths([path]), path).toMatchObject({
        pathClass, tier: "Tier2Protected", requiredCanarySoakHours: 72,
      });
    }

    const tier0 = classifyAffectedPaths(["packages/core/src/telemetry.ts"]);
    expect(tier0.tier).toBe("Tier0DraftFix");
    expect(tier0.requiredCanarySoakHours).toBe(24);
    expect(tier0.autoMergeAllowed).toBe(false);

    const tier1 = classifyAffectedPaths(["packages/core/src/ics.ts"]);
    expect(tier1.tier).toBe("Tier1Routine");
    expect(tier1.requiredCanarySoakHours).toBe(48);
    expect(tier1.autoMergeAllowed).toBe(false);

    const sampleDiff = [
      "+++ b/packages/engine/src/helper.ts",
      "-const MATCH_WEIGHTS = { fit: 0.7 };",
      "+const MATCH_WEIGHTS = { fit: 0.2 };",
    ].join("\n");
    const extracted = extractRuntimeConfigDiffsFromPatch(sampleDiff, ["packages/engine/src/helper.ts"]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.kind).toBe("matching_weight");

    expect(classifyAffectedPaths(["packages/engine/src/helper.ts"], extracted)).toMatchObject({
      tier: "Tier2Protected",
      requiredCanarySoakHours: 72,
      autoMergeAllowed: false,
    });
  });
});
