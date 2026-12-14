import { describe, expect, test } from "vitest";
import { hasUnrenderedTemplateTokens, lintComplianceCopy } from "../src/pacing/compliance.ts";

describe("core-compliance-single-brace-token", () => {
  test("core-compliance-single-brace-token", () => {
    expect(hasUnrenderedTemplateTokens("Hi {firstName}, welcome")).toBe(true); expect(hasUnrenderedTemplateTokens("Hi {{ firstName }}, welcome")).toBe(true);
    expect(hasUnrenderedTemplateTokens("Hi Maya, welcome")).toBe(false); const lint = lintComplianceCopy({ channel: "sms", text: "Hi {firstName}, reply STOP to opt out" } as never); expect(lint.violations).toContain("unrendered_template_variable");
  });
});
