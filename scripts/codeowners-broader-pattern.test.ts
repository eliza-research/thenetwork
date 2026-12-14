import { describe, expect, test } from "vitest";
import { verifyCodeownersCoverage } from "./ci-tier-guard.ts";

describe("CODEOWNERS coverage patterns", () => {
  test("an ancestor directory entry covers the required paths under it", () => {
    const content = ["/spec/ @owners", "/packages/ @owners", "/.github/ @owners", "/prompts/ @owners", "/weights/ @owners", "/scripts/ @owners"].join("\n");
    expect(verifyCodeownersCoverage(content)).toEqual({ ok: true, missing: [] });
  });

  test("glob and catch-all entries cover, unrelated entries do not", () => {
    expect(verifyCodeownersCoverage("* @owners")).toEqual({ ok: true, missing: [] });
    expect(verifyCodeownersCoverage("/spec/*.md @owners", ["/spec/corp*.md"])).toEqual({ ok: true, missing: [] });
    expect(verifyCodeownersCoverage("/packages/** @owners", ["/packages/corporation/"])).toEqual({ ok: true, missing: [] });
    expect(verifyCodeownersCoverage("/docs/ @owners", ["/spec/lock.json"])).toEqual({ ok: false, missing: ["/spec/lock.json"] });
    expect(verifyCodeownersCoverage("/spec/ ", ["/spec/lock.json"])).toEqual({ ok: false, missing: ["/spec/lock.json"] });
  });
});
