import { describe, expect, test } from "vitest";
import { MARKETING_EMAIL_TEMPLATES, renderMarketingEmailTemplate } from "../src/constants.ts";

describe("marketing email templates", () => {
  test("the templates cannot be mutated through their export", () => {
    expect(Object.isFrozen(MARKETING_EMAIL_TEMPLATES)).toBe(true);
    const template = Object.values(MARKETING_EMAIL_TEMPLATES)[0]!;
    expect(Object.isFrozen(template)).toBe(true);
    expect(Object.isFrozen(template.requiredVariables)).toBe(true);
    expect(Object.isFrozen(template.legalGuardrails)).toBe(true);
    expect(() => {
      (template.requiredVariables as string[]).length = 0;
    }).toThrow();
    const rendered = renderMarketingEmailTemplate(template.id, {});
    expect(rendered.missingVariables).toEqual([...template.requiredVariables]);
  });
});
