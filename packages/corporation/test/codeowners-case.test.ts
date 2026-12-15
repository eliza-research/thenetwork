import { describe, expect, it } from "vitest";
import { REQUIRED_CODEOWNERS_PATHS, verifyCodeownersCoverage } from "../../../scripts/ci-tier-guard.ts";

describe("verifyCodeownersCoverage path case", () => {
  it("does not count a differently-cased CODEOWNERS pattern as covering the required path", () => {
    // GitHub CODEOWNERS patterns follow gitignore rules and match paths
    // case-sensitively, so /SPEC/MEMBERAGE.MD does not protect
    // spec/memberAge.md. The guard must report it missing, not pass.
    const content = REQUIRED_CODEOWNERS_PATHS
      .map((p) => `${p === "/spec/memberAge.md" ? "/SPEC/MEMBERAGE.MD" : p} @eliza-research/maintainers`)
      .join("\n");
    const result = verifyCodeownersCoverage(content);
    expect(result.ok).toBe(false);
    expect(result.missing).toEqual(["/spec/memberAge.md"]);
  });

  it("still passes when every required path is spelled exactly", () => {
    const content = REQUIRED_CODEOWNERS_PATHS
      .map((p) => `${p} @eliza-research/maintainers`)
      .join("\n");
    expect(verifyCodeownersCoverage(content)).toEqual({ ok: true, missing: [] });
  });
});
