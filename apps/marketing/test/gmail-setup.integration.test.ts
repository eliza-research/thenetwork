import { request as httpRequest, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { GmailLocalAdapter, type GmailLocalDriver } from "../src/adapters/gmail-draft.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const account = "operator@example.test";
const statusPath = "/api/gmail/status";
const checkPath = "/api/gmail/status/check";
const settingsPath = "/api/gmail/setup/chrome";
const accountPath = "/api/gmail/setup/account";
const setupRoutes = [statusPath, checkPath, settingsPath, accountPath];
const ready = { status: "ready", cdpConnected: true, activeAccount: account } as const;

async function setup(overrides: { env?: NodeJS.ProcessEnv; hostname?: string } = {}) {
  const clock = new SimClock(Date.parse("2026-11-29T12:00:00Z"));
  const store = new MemoryMarketingStore({ clock });
  const env = {
    MARKETING_ENV: "test",
    MARKETING_GMAIL_ACCOUNT: account,
    MARKETING_UNSUBSCRIBE_SECRET: "gmail-setup-signing-fixture",
    TRAJECTORY_MASTER_KEY: "11".repeat(32),
    ...overrides.env,
  };
  const driver = {
    kind: "playwright_cdp" as const,
    detectDebugEndpoint: vi.fn<() => Promise<string | null>>().mockResolvedValue("fixture:browser-1"),
    run: vi.fn<GmailLocalDriver["run"]>().mockResolvedValue(ready),
  };
  const adapter = new GmailLocalAdapter({ env, clock, store, driver });
  const status = vi.fn((probeBrowser: boolean) => adapter.getStatus({ probeBrowser }));
  const openChromeSettings = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const openGmailAccount = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const openGmailDraft = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const server = await createMarketingServer({
    hostname: overrides.hostname ?? "127.0.0.1", port: 0, store, clock, env,
    gmailSetup: { status, openChromeSettings, openGmailAccount }, openGmailDraft,
  });
  onTestFinished(() => server.stop());

  async function api(path: string, options: {
    method?: "POST" | "GET"; body?: unknown; auth?: boolean; headers?: Record<string, string>;
  } = {}) {
    const method = options.method ?? (path === statusPath ? "GET" : "POST");
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest(server.url + path, {
        method,
        headers: {
          ...(options.auth === false ? {} : { authorization: `Bearer ${server.token}` }),
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
          ...options.headers,
        },
      }, resolve);
      req.once("error", reject);
      req.end(method === "POST" ? JSON.stringify(options.body ?? {}) : undefined);
    });
    const body: unknown = JSON.parse(await text(response));
    return { status: response.statusCode, body };
  }

  return { api, store, driver, status, openChromeSettings, openGmailAccount, openGmailDraft, origin: server.url };
}

describe('spec/marketingPolicy.md, "An operator can review an expected operational email in local Gmail"', () => {
  test("setup checks the configured mailbox on request and preserves queued outreach", async () => {
    const { api, store, driver, openChromeSettings, openGmailDraft } = await setup();
    await store.createCampaign({ id: "venues", name: "Venues", slug: "venues", appId: "ntwrk", status: "active" });
    await store.upsertHuman({
      id: "coordinator", handleOrEmailHmac: "fixture-contact", channel: "email", role: "creator",
      displayLabel: "Venue coordinator", lowestAge: 30, contactEmail: "coordinator@example.test",
    });
    const queued = await store.createOutreachMessage({
      campaignId: "venues", humanId: "coordinator", agentId: "venue-agent", channel: "email",
      tier: 1, bodySummary: "Schedule a walkthrough.", leakCheckPass: true,
    });
    expect(queued.status).toBe("queued");

    expect(await api(statusPath)).toMatchObject({
      status: 200, body: { status: "unchecked", configured: true, ok: false, cdpReachable: true, cdpConnected: false },
    });
    expect(await api(settingsPath)).toEqual({ status: 200, body: { ok: true } });
    expect(openChromeSettings).toHaveBeenCalledExactlyOnceWith();
    expect(driver.run).not.toHaveBeenCalled();

    expect(await api(checkPath)).toMatchObject({
      status: 200, body: { status: "ready", ok: true, account, cdpConnected: true },
    });
    expect(driver.run.mock.calls.map(([input]) => [input.action, input.account])).toEqual([["status", account]]);
    expect(openGmailDraft).not.toHaveBeenCalled();
    expect(await store.listOutreachMessages()).toEqual([queued]);
    expect(await store.getHuman("coordinator")).toMatchObject({ dailySendsToday: 0 });
  });

  test("an unconfigured sender can open settings without running a mailbox check", async () => {
    const { api, driver, openChromeSettings } = await setup({ env: { MARKETING_GMAIL_ACCOUNT: undefined } });
    for (const path of [statusPath, checkPath]) {
      expect(await api(path)).toMatchObject({
        status: 200, body: { status: "unconfigured", configured: false, ok: false, account: null },
      });
    }
    expect(await api(settingsPath)).toEqual({ status: 200, body: { ok: true } });
    expect(driver.run).not.toHaveBeenCalled();
    expect(openChromeSettings).toHaveBeenCalledExactlyOnceWith();
  });

  test("authentication, same-origin and loopback host checks precede local diagnostics", async () => {
    const { api, status, openChromeSettings, openGmailAccount, origin } = await setup();
    for (const path of setupRoutes) {
      expect((await api(path, { auth: false })).status).toBe(401);
      expect((await api(path, { headers: { origin: "https://remote.example.test" } })).status).toBe(403);
      expect((await api(path, { headers: { host: "marketing.example.test" } })).status).toBe(403);
    }
    expect(status).not.toHaveBeenCalled();
    expect(openChromeSettings).not.toHaveBeenCalled();
    expect(openGmailAccount).not.toHaveBeenCalled();
    expect((await api(settingsPath, { headers: { origin } })).status).toBe(200);
    expect(openChromeSettings).toHaveBeenCalledExactlyOnceWith();
  });

  test.each([
    ["staging", "127.0.0.1"], ["production", "127.0.0.1"], ["test", "0.0.0.0"],
  ])("disables machine-local actions for %s on %s", async (mode, hostname) => {
    const { api, status, openChromeSettings, openGmailAccount } = await setup({ env: { MARKETING_ENV: mode }, hostname });
    for (const path of setupRoutes) {
      expect((await api(path)).status).toBe(403);
    }
    expect(status).not.toHaveBeenCalled();
    expect(openChromeSettings).not.toHaveBeenCalled();
    expect(openGmailAccount).not.toHaveBeenCalled();
  });

  test("requires an explicit POST and rejects caller-selected accounts and destinations", async () => {
    const { api, driver, openChromeSettings, openGmailAccount } = await setup();
    for (const path of [checkPath, settingsPath, accountPath]) {
      expect((await api(path, { method: "GET" })).status).toBeGreaterThanOrEqual(400);
    }
    expect((await api(checkPath, { body: { account: "other@example.test" } })).status).toBe(400);
    expect((await api(settingsPath, { body: { url: "https://remote.example.test" } })).status).toBe(400);
    expect((await api(accountPath, { body: { url: "https://remote.example.test" } })).status).toBe(400);
    expect((await api(accountPath, { body: { account: "other@example.test" } })).status).toBe(400);
    expect(driver.run).not.toHaveBeenCalled();
    expect(openChromeSettings).not.toHaveBeenCalled();
    expect(openGmailAccount).not.toHaveBeenCalled();
  });

  test("opening Gmail lets the operator switch accounts before an explicit recheck", async () => {
    const { api, driver, openGmailAccount, openGmailDraft, openChromeSettings, origin } = await setup();
    driver.run.mockResolvedValueOnce({ status: "account_mismatch", cdpConnected: true });
    expect(await api(checkPath)).toMatchObject({ status: 200, body: { ok: false, status: "account_mismatch" } });
    expect(openGmailAccount).not.toHaveBeenCalled();
    expect(await api(accountPath, { headers: { origin } })).toEqual({ status: 200, body: { ok: true } });
    expect(openGmailAccount).toHaveBeenCalledExactlyOnceWith();
    expect(openChromeSettings).not.toHaveBeenCalled();
    expect(openGmailDraft).not.toHaveBeenCalled();
    expect(driver.run).toHaveBeenCalledTimes(1);
    expect(await api(checkPath)).toMatchObject({ status: 200, body: { ok: true, status: "ready" } });
    expect(driver.run).toHaveBeenCalledTimes(2);
  });

  test("scrubs diagnostic and launcher failures and permits an operator retry", async () => {
    const { api, driver, openChromeSettings, openGmailAccount } = await setup();
    const privateMessage = "private Chrome profile path or mailbox data";
    expect(await api(checkPath)).toMatchObject({ status: 200, body: { ok: true, status: "ready" } });
    driver.run.mockRejectedValueOnce(new Error(privateMessage));
    openChromeSettings.mockRejectedValueOnce(new Error(privateMessage));
    openGmailAccount.mockRejectedValueOnce(new Error(privateMessage));
    for (const path of [checkPath, settingsPath, accountPath]) {
      const failed = await api(path);
      expect(failed.status).toBe(503);
      const message = JSON.stringify(failed.body);
      expect(message).not.toContain(privateMessage);
      if (path === accountPath) expect(message).toContain("https://mail.google.com/");
    }
    expect(await api(statusPath)).toMatchObject({ status: 200, body: { ok: false, cdpConnected: false } });
    expect(await api(checkPath)).toMatchObject({ status: 200, body: { ok: true, status: "ready" } });
    expect((await api(settingsPath)).status).toBe(200);
    expect((await api(accountPath)).status).toBe(200);
  });

  test("concurrent checks share one browser prompt and a later check can run again", async () => {
    const { api, driver } = await setup();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    driver.run.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return ready;
    });
    const checks = Promise.all([api(checkPath), api(checkPath)]);
    try {
      await Promise.race([started.promise, checks]);
      expect((await api(statusPath)).status).toBe(200);
    } finally {
      release.resolve();
    }
    for (const response of await checks) {
      expect(response).toMatchObject({ status: 200, body: { ok: true, status: "ready" } });
    }
    expect(driver.run).toHaveBeenCalledTimes(1);
    expect((await api(checkPath)).status).toBe(200);
    expect(driver.run).toHaveBeenCalledTimes(2);
  });

  test.each([
    { endpoint: null, status: "local_chrome_required" },
    { endpoint: "fixture:browser-2", status: "unchecked" },
  ])("a late mailbox check preserves $status after Chrome changes", async ({ endpoint, status }) => {
    const { api, driver } = await setup();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    driver.run.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return ready;
    });
    const pending = api(checkPath);
    const changed = {
      status: 200, body: { status, ok: false, cdpReachable: endpoint !== null, cdpConnected: false, checkedAt: null },
    };
    try {
      await Promise.race([started.promise, pending]);
      driver.detectDebugEndpoint.mockResolvedValue(endpoint);
      expect(await api(statusPath)).toMatchObject(changed);
    } finally {
      release.resolve();
    }
    expect(await pending).toMatchObject(changed);
    expect(await api(statusPath)).toMatchObject(changed);
    expect(driver.run).toHaveBeenCalledTimes(1);

    driver.detectDebugEndpoint.mockResolvedValue("fixture:browser-2");
    expect(await api(checkPath)).toMatchObject({ status: 200, body: { status: "ready", ok: true } });
    expect(driver.run).toHaveBeenCalledTimes(2);
  });
});
