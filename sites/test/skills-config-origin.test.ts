import { expect, test } from "vitest";
import { skillsConfig } from "../skills.config.ts";

test("a backend origin with a path, query or credentials is refused, not kept", () => {
  expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/base" })).toThrow(/must be an origin/);
  expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com?next=/mcp" })).toThrow(/must be an origin/);
  expect(() => skillsConfig({ BACKEND_ORIGIN: "https://user:secret@api.example.com" })).toThrow(/must be an origin/);
  expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com#section" })).toThrow(/must be an origin/);
});

test("a plain backend origin is kept, without a trailing slash", () => {
  expect(skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/" }).BACKEND_ORIGIN).toBe("https://api.example.com");
  expect(skillsConfig({}).BACKEND_ORIGIN).toBe("https://api.ntwrk.party");
});

test("an MCP URL template with a query is refused", () => {
  expect(() => skillsConfig({ MCP_URL: "https://{domain}/mcp?token=abc" })).toThrow(/must not carry/);
  expect(skillsConfig({}).MCP_URL).toBe("https://{domain}/mcp");
});
