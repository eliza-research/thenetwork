import { describe, expect, test } from "vitest";
import { lintComplianceCopy } from "../src/pacing/compliance.ts";

describe("core-ftc-sponsored-hashtag", () => {
  test("core-ftc-sponsored-hashtag", () => {
    { expect(lintComplianceCopy({ channel: "creator", text: "check this #sponsored post", hasNativePaidToggle: true } as never).violations).not.toContain("missing_ftc_disclosure"); }
    { expect(lintComplianceCopy({ channel: "creator", text: "check this #ad post", hasNativePaidToggle: true } as never).violations).not.toContain("missing_ftc_disclosure"); expect(lintComplianceCopy({ channel: "creator", text: "check this post", hasNativePaidToggle: true } as never).violations).toContain("missing_ftc_disclosure"); }
  });
});
