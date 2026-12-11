import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  AgentLifecycleManager,
  normalizeAuthMode,
  type MeteredConnectionMode,
} from "../src/agent-lifecycle.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import { parseCreateAgent } from "../src/validation.ts";

const AGENT_LIFECYCLE_PATH = resolve(import.meta.dirname, "../src/agent-lifecycle.ts");

describe("Issue #1685: zero consumer-subscription OAuth/CLI/browser pooling in agent-lifecycle.ts", () => {
  test("static source audit confirms consumer subscription pooling paths are permanently deleted", () => {
    const source = readFileSync(AGENT_LIFECYCLE_PATH, "utf8");

    const forbiddenPatterns: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
      { label: "SubscriptionProvider reference", re: /\bSubscriptionProvider\b/ },
      { label: "SubscriptionConnectionMode type", re: /\bSubscriptionConnectionMode\b/ },
      { label: "cliCommandForProvider helper", re: /\bcliCommandForProvider\b/ },
      { label: "PROVIDER_CLI_ENV_ALLOWLIST map", re: /\bPROVIDER_CLI_ENV_ALLOWLIST\b/ },
      { label: "BASE_CLI_ENV_ALLOWLIST map", re: /\bBASE_CLI_ENV_ALLOWLIST\b/ },
      { label: "CliProcessRunner / defaultCliRunner", re: /\b(?:CliProcessRunner|defaultCliRunner|buildCliStdinPayload|sanitizeCliEnv)\b/ },
      { label: "BrowserSessionRunner / OAuthOrApiRunner", re: /\b(?:BrowserSessionRunner|OAuthOrApiRunner)\b/ },
      { label: "spawnProcess subprocess execution", re: /\bspawnProcess\b/ },
      { label: "consumer CLI auth branch", re: /authMode\s*===\s*["']cli["']/ },
      { label: "consumer browser auth branch", re: /authMode\s*===\s*["']browser["']/ },
      { label: "consumer oauth auth branch", re: /authMode\s*===\s*["']oauth["']/ },
      { label: "consumer session aliases", re: /["'](?:cli_session|browser_profile|oauth_session|codex-cli|gemini-cli)["']/ },
    ];

    for (const { label, re } of forbiddenPatterns) {
      expect(source, `Expected zero occurrences of ${label} in agent-lifecycle.ts`).not.toMatch(re);
    }
  });

  test("normalizeAuthMode accepts only metered api/mcp modes and rejects consumer auth modes", () => {
    expect(normalizeAuthMode("api")).toBe("api");
    expect(normalizeAuthMode("api_key")).toBe("api");
    expect(normalizeAuthMode("mcp")).toBe("mcp");

    for (const bad of ["cli", "browser", "oauth", "cli_session", "browser_profile", "oauth_session"]) {
      expect(() => normalizeAuthMode(bad as unknown as MeteredConnectionMode)).toThrow(
        /only metered "api" and "mcp" modes are permitted/,
      );
    }

    for (const badMode of ["cli", "browser", "oauth"]) {
      expect(() =>
        parseCreateAgent({
          personaId: "sloane",
          displayName: "Sloane",
          appId: "slop",
          provider: "surplus",
          authMode: badMode,
        }),
      ).toThrow();
    }
    expect(
      parseCreateAgent({
        personaId: "sloane",
        displayName: "Sloane",
        appId: "slop",
        provider: "surplus",
        authMode: "api",
      }).authMode,
    ).toBe("api");
  });

  test("ensureCanonicalRoster provisions metered API agents and legacy consumer auth rows fail closed", async () => {
    const clock = new SimClock(Date.parse("2026-12-11T12:00:00.000Z"));
    const store = new MemoryMarketingStore({ clock });
    const apiRunner = vi.fn().mockResolvedValue({
      ok: true,
      text: "metered-api-ok",
      model: "gpt-6-luna",
      inputTokens: 10,
      outputTokens: 5,
      costMicros: 100,
    });
    const manager = new AgentLifecycleManager({
      store,
      clock,
      env: { NODE_ENV: "test" },
      dryRun: false,
      apiRunner,
    });

    const roster = await manager.ensureCanonicalRoster();
    expect(roster.length).toBe(5);
    for (const agent of roster) {
      expect(agent.authMode).toBe("api");
      expect(agent.sessionRef.startsWith("api:")).toBe(true);
    }

    for (const legacyMode of ["cli", "browser", "oauth"] as const) {
      const legacy = await store.upsertAgent({
        id: `legacy-${legacyMode}`,
        personaId: "sloane",
        displayName: "Legacy Sloane",
        appId: "slop",
        provider: "claude",
        authMode: legacyMode,
        sessionRef: `legacy:${legacyMode}`,
        sessionHealthy: true,
      });
      const res = await manager.dispatchTurn(legacy.id, "Draft a short invite.", {
        dryRun: false,
        allowFailover: false,
        deterministicTaskHint: null,
      });
      expect(res.ok).toBe(false);
      expect(res.blockedReason).toContain("red_mode_blocked_consumer_cli_subscription");
    }
    expect(apiRunner).not.toHaveBeenCalled();
  });
});
