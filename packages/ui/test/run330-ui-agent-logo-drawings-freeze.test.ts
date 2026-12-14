import { describe, expect, test } from "vitest";
import { agentLogoDrawings } from "../src/brand/agentLogos.ts";

describe("ui-agent-logo-drawings-freeze", () => {
  test("ui-agent-logo-drawings-freeze", () => {
    expect(Object.isFrozen(agentLogoDrawings)).toBe(true); expect(() => { (agentLogoDrawings as Record<string, unknown>).ChatGpt = { viewBox: "0 0 1 1", evenOdd: false, paths: [] }; }).toThrow();
    expect(agentLogoDrawings.ChatGpt.viewBox).toBe("0 0 24 24"); expect(agentLogoDrawings.Claude.paths.length).toBeGreaterThan(0);
  });
});
