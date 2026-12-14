import { describe, expect, test } from "vitest";
import { dnsStageSlug } from "./alchemy-sites.ts";

describe("dnsStageSlug", () => {
  test("a negative or non-finite max length falls back to the default bound", () => {
    expect(dnsStageSlug("preview-feature-branch", -1)).toBe("preview-feature-branch");
    expect(dnsStageSlug("preview-feature-branch", Number.NaN)).toBe("preview-feature-branch");
    expect(dnsStageSlug("preview-feature-branch", 0.5)).toBe("preview-feature-branch");
    expect(dnsStageSlug("preview-feature-branch", 7)).toBe("preview");
    expect(dnsStageSlug("preview-feature-branch")).toBe("preview-feature-branch");
  });
});
