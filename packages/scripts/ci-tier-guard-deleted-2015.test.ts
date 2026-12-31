import { describe, expect, it } from "vitest";
import { extractRuntimeConfigDiffsFromPatch } from "./ci-tier-guard.ts";

describe("extractRuntimeConfigDiffsFromPatch deleted files", () => {
  it("attributes a deleted file's removed config lines to the deleted file", () => {
    const diff = [
      "diff --git a/packages/engine/src/helper.ts b/packages/engine/src/helper.ts",
      "--- a/packages/engine/src/helper.ts",
      "+++ b/packages/engine/src/helper.ts",
      "@@ -1 +1 @@",
      "-export const helper = 1;",
      "+export const helper = 2;",
      "diff --git a/packages/engine/src/weights.ts b/packages/engine/src/weights.ts",
      "deleted file mode 100644",
      "--- a/packages/engine/src/weights.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-const MATCH_WEIGHTS = { fit: 0.7 };",
    ].join("\n");
    const extracted = extractRuntimeConfigDiffsFromPatch(diff, ["packages/engine/src/helper.ts", "packages/engine/src/weights.ts"]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({ kind: "matching_weight", target: "packages/engine/src/weights.ts" });
  });
});
