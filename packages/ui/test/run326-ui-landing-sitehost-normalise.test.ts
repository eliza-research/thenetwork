import { describe, expect, test } from "vitest";
import { landingLinks } from "../src/brand/landing.ts";

describe("ui-landing-sitehost-normalise", () => {
  test("ui-landing-sitehost-normalise", () => {
    const links = landingLinks("Peon", { textLine: "+12125550102", siteHost: " https://Staging.Example.com/ " });
    expect(links.skillUrl).toMatch(/^https:\/\/staging\.example\.com\//);
    expect(links.skillUrl).not.toContain("https://https");
    expect(landingLinks("Peon", { textLine: "+12125550102", siteHost: "staging.example.com" }).skillUrl).toMatch(/^https:\/\/staging\.example\.com\//);
  });
});
