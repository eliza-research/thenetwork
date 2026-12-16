import { describe, expect, it } from "vitest";
import { browserAgentEnv, LIVE_PROVIDER_ENV_KEYS } from "./test-browser-agents.ts";

describe("browserAgentEnv", () => {
  it("clears every live provider key before the browser suites run", () => {
    const env: NodeJS.ProcessEnv = { KEEP_ME: "kept" };
    for (const key of LIVE_PROVIDER_ENV_KEYS) env[key] = "live-value";
    const child = browserAgentEnv(env, "/playwright/index.mjs");
    for (const key of LIVE_PROVIDER_ENV_KEYS) expect(child[key], key).toBe("");
    expect(child.NETWORK_CHANNEL).toBe("");
    expect(child.CLOUDFLARE_AI_TOKEN).toBe("");
    expect(child.PLAYWRIGHT_MODULE).toBe("/playwright/index.mjs");
    expect(child.REQUIRE_BROWSER_AGENTS).toBe("1");
    expect(child.KEEP_ME).toBe("kept");
    expect(env.NETWORK_CHANNEL).toBe("live-value");
  });
});
