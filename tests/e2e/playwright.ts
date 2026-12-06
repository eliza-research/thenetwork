import { loadPlaywrightModule } from "../../packages/mock-services/src/browser-agent.ts";

export const requireBrowserAgents = process.env.REQUIRE_BROWSER_AGENTS === "1";
export const runBrowserE2e = Boolean(process.env.PLAYWRIGHT_MODULE) || requireBrowserAgents;

export async function importE2ePlaywright(): Promise<any> {
  if (process.env.PLAYWRIGHT_MODULE) {
    return await import(process.env.PLAYWRIGHT_MODULE);
  }
  return await loadPlaywrightModule();
}
