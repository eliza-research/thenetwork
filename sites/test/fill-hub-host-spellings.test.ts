import { describe, expect, test } from "vitest";
import { fill } from "../sites.ts";

const env = { MCP_URL: "https://{domain}.staging.example/mcp" };

describe("hub link rewriting in site builds", () => {
  test("case, trailing-dot and default-port spellings follow the build origin", () => {
    const text = [
      "HTTPS://NTWRK.PARTY/mcp",
      "https://ntwrk.party./mcp",
      "https://ntwrk.party:443/mcp",
      "https://NTWRK.PARTY./oauth",
      "https://ntwrk.party:443/oauth/authorize",
    ].join(" ");
    expect(fill(text, env)).toBe([
      "https://ntwrk.party.staging.example/mcp",
      "https://ntwrk.party.staging.example/mcp",
      "https://ntwrk.party.staging.example/mcp",
      "https://ntwrk.party.staging.example/oauth",
      "https://ntwrk.party.staging.example/oauth/authorize",
    ].join(" "));
  });
  test("lookalike hosts and other paths stay untouched", () => {
    const text = "https://ntwrk.party/mcp https://notntwrk.party/mcp https://ntwrk.party.evil.example/mcp https://ntwrk.party:8443/mcp https://ntwrk.party/about";
    expect(fill(text, env)).toBe("https://ntwrk.party.staging.example/mcp https://notntwrk.party/mcp https://ntwrk.party.evil.example/mcp https://ntwrk.party:8443/mcp https://ntwrk.party/about");
  });
});
