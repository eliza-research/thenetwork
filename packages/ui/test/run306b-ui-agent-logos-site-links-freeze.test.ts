import { describe, expect, test } from "vitest";
import { agentLogoDrawings } from "../src/brand/agentLogos.ts";
import { sitePageLinks } from "../src/brand/landing.ts";

describe("ui agent logos/site links", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(agentLogoDrawings)).toBe(true);
    expect(Object.isFrozen(agentLogoDrawings.Claude)).toBe(true);
    expect(Object.isFrozen(agentLogoDrawings.Claude.paths)).toBe(true);
    expect(Object.isFrozen(sitePageLinks)).toBe(true);
    expect(Object.isFrozen(sitePageLinks.PrivacyPage)).toBe(true);
  });
});
