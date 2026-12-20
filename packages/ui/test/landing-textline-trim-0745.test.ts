import { describe, expect, it } from "vitest";
import { ntwrkBrand } from "@thenetwork/core/rules/brandIdentity";
import { landingLinks } from "../src/brand/landing.ts";

describe("landing links text line", () => {
  it("a padded number is trimmed in the link and the shown number", () => {
    const links = landingLinks(ntwrkBrand.app, { textLine: "  +15555550100  " });
    expect(links.textLine).toBe("+15555550100");
    expect(links.messagesHref.startsWith("sms:+15555550100?body=")).toBe(true);
  });
  it("an unpadded number is unchanged", () => {
    const links = landingLinks(ntwrkBrand.app, { textLine: "+15555550100" });
    expect(links.textLine).toBe("+15555550100");
    expect(links.messagesHref.startsWith("sms:+15555550100?body=")).toBe(true);
  });
});
