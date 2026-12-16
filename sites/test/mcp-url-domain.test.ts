import { describe, expect, test } from "vitest";
import { mcpUrlFor } from "../skills.config.ts";

describe("mcpUrlFor domain spelling", () => {
  test("a capitalised, trailing-dot domain still names its app and staging origin", () => {
    const env = {
      PLATFORM_ENV: "staging",
      STAGING_SITE_ORIGINS: JSON.stringify({ slop: "https://staging-slop.example.net" }),
      BACKEND_ORIGIN: "https://api-staging.example.net",
    };
    expect(mcpUrlFor("SLOP.DATE.", env)).toBe("https://staging-slop.example.net/mcp");
    expect(mcpUrlFor("slop.date", env)).toBe("https://staging-slop.example.net/mcp");
  });

  test("the production template gets the canonical host name", () => {
    expect(mcpUrlFor("Slop.Date.", {})).toBe("https://slop.date/mcp");
  });
});
