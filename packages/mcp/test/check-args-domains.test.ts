import { describe, expect, test } from "vitest";
import type { McpApp } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

// Only id/name are read on these paths; domainsOn keys off the host id and surface.
const ntwrk = { id: "ntwrk", name: "The Network" } as McpApp;

describe("checkArgs domain surface gate", () => {
  test("a domain the surface does not offer is not well-formed (never dating on a non-dating OpenAI surface)", () => {
    // toolDefs advertises domainsOn(surface, host) only, and callTool refuses the rest;
    // checkArgs must agree, or the handler counts the refused call against the daily cap.
    expect(checkArgs("manage_domains", { enable: ["dating"] }, [], ntwrk, "openai").ok).toBe(false);
    expect(checkArgs("manage_domains", { disable: ["dating"] }, [], ntwrk, "openai").ok).toBe(false);
    expect(checkArgs("prepare_signup", { firstName: "Ari", domains: ["dating"] }, [], ntwrk, "openai").ok).toBe(false);
  });

  test("domains the surface offers still pass", () => {
    expect(checkArgs("manage_domains", { enable: ["friendship"] }, [], ntwrk, "openai").ok).toBe(true);
    expect(checkArgs("prepare_signup", { firstName: "Ari", domains: ["friendship"] }, [], ntwrk, "openai").ok).toBe(true);
    expect(checkArgs("manage_domains", { enable: ["dating"] }, [], ntwrk, "full").ok).toBe(true);
  });
});
