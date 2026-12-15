import { expect, test } from "vitest";
import { mcpUrlFor, skillsConfig } from "../skills.config.ts";

test("the MCP template {domain} must start the host, not sit in userinfo or the path", () => {
  expect(() => skillsConfig({ MCP_URL: "https://{domain}@evil.example/mcp" })).toThrow(/start of the host/);
  expect(() => skillsConfig({ MCP_URL: "https://evil.example/{domain}/mcp" })).toThrow(/start of the host/);
  expect(() => skillsConfig({ MCP_URL: "https://evil.example/mcp?site={domain}" })).toThrow(/start of the host/);
  expect(() => skillsConfig({ MCP_URL: "https://{domain}.example/{domain}/mcp" })).toThrow(/start of the host/);
  expect(() => skillsConfig({ MCP_URL: "https://evil.example/mcp" })).toThrow(/start of the host/);
});

test("host templates still name each site's own MCP server", () => {
  expect(skillsConfig({}).MCP_URL).toBe("https://{domain}/mcp");
  expect(mcpUrlFor("slop.date", { MCP_URL: "https://{domain}.dev.example.test/mcp" })).toBe("https://slop.date.dev.example.test/mcp");
  expect(mcpUrlFor("slop.date", { MCP_URL: "https://{domain}:8443/mcp" })).toBe("https://slop.date:8443/mcp");
});
