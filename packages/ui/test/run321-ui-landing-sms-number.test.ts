import { describe, expect, test } from "vitest";
import { landingLinks } from "../src/brand/landing.ts";

describe("ui-landing-sms-number", () => {
  test("ui-landing-sms-number", () => {
    const links = landingLinks("Friends", { textLine: "+1 (415) 555-0132" });
    expect(links.messagesHref.startsWith("sms:+14155550132?body=")).toBe(true);
    expect(links.textLine).toBe("+1 (415) 555-0132");
  });
});
