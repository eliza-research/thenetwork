import { describe, expect, test } from "vitest";
import { fill, site, skillDescription, skillVersion, turnstileScriptUrl } from "./sites.ts";

describe("sites hardening", () => {
  test("turnstileScriptUrl rejects query strings like router.ts", () => {
    const devEnv = { PLATFORM_ENV: "dev", NODE_ENV: "development" };
    expect(
      turnstileScriptUrl({
        ...devEnv,
        TURNSTILE_SCRIPT_URL: "http://127.0.0.1:41234/turnstile/v0/api.js?x=1",
      }),
    ).toBe("");
    expect(
      turnstileScriptUrl({
        ...devEnv,
        TURNSTILE_SCRIPT_URL: "http://127.0.0.1:41234/turnstile/v0/api.js",
      }),
    ).toBe("http://127.0.0.1:41234/turnstile/v0/api.js");
  });

  test("site() normalizes whitespace and domain case", () => {
    expect(site(" SLOP.DATE ").app).toBe("love");
    expect(site("  NTWRK.PARTY  ").app).toBe("ntwrk");
  });

  test("skillDescription and skillVersion handle CRLF frontmatter, malformed YAML, and whitespace-only versions safely", () => {
    const crlf = "---\r\ndescription: Join Love\r\nmetadata:\r\n  version: \"1.2.3\"\r\n---\r\nBody";
    expect(skillDescription(crlf)).toBe("Join Love");
    expect(skillVersion(crlf)).toBe("1.2.3");

    expect(skillDescription("---\n: [unterminated\n---\nBody")).toBe("");
    expect(() => skillVersion("---\nmetadata:\n  version: \"   \"\n---\nBody")).toThrow(/metadata\.version/i);
  });

  test("fill rewrites backticked canonical site URLs for staging and ignores $-replacement patterns", () => {
    const stagingEnv = {
      PLATFORM_ENV: "staging",
      BACKEND_ORIGIN: "https://api-staging.example.test",
      STAGING_SITE_ORIGINS: JSON.stringify({
        ntwrk: "https://stage-ntwrk.pages.dev",
        love: "https://stage-love.pages.dev",
        career: "https://stage-career.pages.dev",
        friendship: "https://stage-friends.pages.dev",
      }),
    };
    const out = fill("Open `https://slop.date` or visit https://slop.date/join.", stagingEnv, "slop.date");
    expect(out).toBe("Open `https://stage-love.pages.dev` or visit https://stage-love.pages.dev/join.");

    const dollarEnv = {
      BACKEND_ORIGIN: "https://api.example.test",
      MCP_URL: "https://{domain}/$&/mcp",
    };
    const mcpOut = fill("Connect to https://ntwrk.party/mcp today", dollarEnv, "ntwrk.party");
    expect(mcpOut).toBe("Connect to https://ntwrk.party/$&/mcp today");
  });
});
