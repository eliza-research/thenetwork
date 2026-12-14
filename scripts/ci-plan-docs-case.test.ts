import { describe, expect, test } from "vitest";
import { plan } from "./ci-plan.ts";

const pr = { event: "pull_request", ref: "refs/pull/1/merge", baseRef: "develop", draft: false };

describe("ci-plan documentation case", () => {
  test("an upper-case markdown extension is documentation", () => {
    const result = plan(pr, () => ["README.MD"], () => new Set());
    expect(result.integration).toBe("none");
    expect(result.fast).toBe(false);
  });

  test("a source change still runs the changed tests", () => {
    const result = plan(pr, () => ["packages/core/src/time.ts"], () => new Set());
    expect(result.integration).toBe("changed");
  });
});
