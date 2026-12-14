import { describe, expect, test } from "vitest";
import { landingLinks } from "../src/brand/landing.ts";

describe("ui-landing-sms-number", () => {
  test("ui-landing-sms-number", () => {
    const links = landingLinks("Ntwrk" as never, { textLine: "+1 (212) 555-0147" });
    expect(links.messagesHref.startsWith("sms:+12125550147?body=")).toBe(true);
  });
});
