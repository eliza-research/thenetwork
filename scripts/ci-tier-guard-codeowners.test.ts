import { describe, expect, it } from "vitest";
import { verifyCodeownersCoverage } from "./ci-tier-guard.ts";

describe("verifyCodeownersCoverage ownerless overrides", () => {
  it("a later ownerless entry for a required pattern removes its coverage", () => {
    const content = [
      "/spec/memberAge.md @eliza-research/maintainers",
      "/spec/memberAge.md",
    ].join("\n");
    expect(verifyCodeownersCoverage(content, ["/spec/memberAge.md"])).toEqual({
      ok: false,
      missing: ["/spec/memberAge.md"],
    });
  });

  it("the slashless spelling of the same pattern overrides too", () => {
    const content = [
      "/spec/memberAge.md @eliza-research/maintainers",
      "spec/memberAge.md",
    ].join("\n");
    expect(verifyCodeownersCoverage(content, ["/spec/memberAge.md"]).ok).toBe(false);
  });

  it("an ownerless entry followed by an owned one is covered", () => {
    const content = [
      "/spec/memberAge.md",
      "/spec/memberAge.md @eliza-research/maintainers",
    ].join("\n");
    expect(verifyCodeownersCoverage(content, ["/spec/memberAge.md"])).toEqual({
      ok: true,
      missing: [],
    });
  });

  it("a single owned entry stays covered", () => {
    const content = "/spec/memberAge.md @eliza-research/maintainers\n";
    expect(verifyCodeownersCoverage(content, ["/spec/memberAge.md"]).ok).toBe(true);
  });
});
