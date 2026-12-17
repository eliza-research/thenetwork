import { expect, test } from "vitest";
import { mcpUrlFor, skillsConfig } from "../skills.config.ts";

test("a padded BACKEND_ORIGIN, MCP_URL or TEXT_LINE reads as the value it names", () => {
  const config = skillsConfig({
    BACKEND_ORIGIN: "  https://api.example.com/  ",
    MCP_URL: "\thttps://{domain}/mcp\n",
    TEXT_LINE: " +18087881821 ",
  });
  expect(config).toEqual({
    BACKEND_ORIGIN: "https://api.example.com",
    MCP_URL: "https://{domain}/mcp",
    TEXT_LINE: "+18087881821",
  });
  expect(mcpUrlFor("slop.date", { MCP_URL: " https://{domain}/mcp " })).toBe("https://slop.date/mcp");
});
