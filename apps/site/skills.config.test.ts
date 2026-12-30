import { describe, expect, test } from "vitest";
import { DEFAULT_BACKEND_ORIGIN, DEFAULT_MCP_URL, DEFAULT_TEXT_LINE, mcpUrlFor, skillsConfig } from "./skills.config.ts";

describe("skillsConfig and mcpUrlFor hardening", () => {
  test("rejects non-http(s) loopback protocols and accepts http IPv6 loopback", () => {
    expect(() => skillsConfig({ BACKEND_ORIGIN: "ftp://localhost:8080" })).toThrow(/must use https/);
    expect(() => skillsConfig({ BACKEND_ORIGIN: "ws://127.0.0.1:8080" })).toThrow(/must use https/);
    expect(() => skillsConfig({ BACKEND_ORIGIN: "javascript://localhost/%0aalert(1)" })).toThrow(/must use https/);
    expect(skillsConfig({ BACKEND_ORIGIN: "http://[::1]:3000/" }).BACKEND_ORIGIN).toBe("http://[::1]:3000");
  });

  test("rejects MCP_URL templates with {domain} outside hostname or with credentials/query/hash", () => {
    expect(() => skillsConfig({ MCP_URL: "https://evil.example/{domain}/mcp" })).toThrow(/place \{domain\} in the host/);
    expect(() => skillsConfig({ MCP_URL: "https://user:pass@{domain}/mcp" })).toThrow(/without credentials/);
    expect(() => skillsConfig({ MCP_URL: "https://{domain}/mcp?debug=1" })).toThrow(/without credentials/);
    expect(() => skillsConfig({ MCP_URL: "https://{domain}/mcp#frag" })).toThrow(/without credentials/);
  });

  test("falls back on whitespace-only env values and trims surrounding spaces", () => {
    const cfg = skillsConfig({
      BACKEND_ORIGIN: "   ",
      MCP_URL: "   ",
      TEXT_LINE: "   ",
    });
    expect(cfg).toEqual({
      BACKEND_ORIGIN: DEFAULT_BACKEND_ORIGIN,
      MCP_URL: DEFAULT_MCP_URL,
      TEXT_LINE: DEFAULT_TEXT_LINE,
    });
    expect(skillsConfig({ BACKEND_ORIGIN: "  https://api.example.com/  " }).BACKEND_ORIGIN).toBe("https://api.example.com");
  });

  test("normalizes domain case/trailing-dot for staging overrides and rejects non-hostname domains", () => {
    const stagingEnv = {
      PLATFORM_ENV: "staging",
      BACKEND_ORIGIN: "https://staging-api.example.com",
      STAGING_SITE_ORIGINS: JSON.stringify({ love: "https://love-staging.pages.dev" }),
    };
    expect(mcpUrlFor("  SLOP.DATE. ", stagingEnv)).toBe("https://love-staging.pages.dev/mcp");
    expect(() => mcpUrlFor("", {})).toThrow(/bare hostname/);
    expect(() => mcpUrlFor("https://slop.date", {})).toThrow(/bare hostname/);
    expect(() => mcpUrlFor("slop.date/evil", {})).toThrow(/bare hostname/);
    expect(() => mcpUrlFor("user@slop.date", {})).toThrow(/bare hostname/);
  });
});
