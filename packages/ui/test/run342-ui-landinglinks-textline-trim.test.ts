import { describe, expect, test } from "vitest";
import { landingLinks } from "../src/brand/landing.ts";

describe("ui-landinglinks-textline-trim", () => {
  test("ui-landinglinks-textline-trim", () => {
    { const links = landingLinks("Slop", { textLine: " +15551234567 ", siteHost: " staging.example.com " }); expect(links.textLine).toBe("+15551234567"); expect(links.messagesHref.startsWith("sms:+15551234567?body=")).toBe(true); expect(links.skillUrl.startsWith("https://staging.example.com")).toBe(true); }
    { const links = landingLinks("Slop", { textLine: "+15551234567" }); expect(links.textLine).toBe("+15551234567"); }
  });
});
