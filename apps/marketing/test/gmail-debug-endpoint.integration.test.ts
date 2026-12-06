import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import { GmailLocalAdapter, openGmailDraft } from "../src/adapters/gmail-draft.ts";

describe('spec/marketingPolicy.md, "An operator can review an expected operational email in local Gmail"', () => {
  test.skipIf(process.platform === "win32")("the draft command uses the configured loopback browser and rejects a remote endpoint", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gmail-draft-endpoint-"));
    onTestFinished(() => rm(dir, { force: true, recursive: true }));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const url = "http://127.0.0.1:48291";
    await writeFile(join(dir, "uvx"), `#!${process.execPath}
process.stdin.resume().on("end", () => {
  if (process.env.BU_CDP_URL === ${JSON.stringify(url)}) process.stdout.write("NTWRK_GMAIL_DRAFT open_for_review\\n");
});
`, { mode: 0o700 });
    vi.stubEnv("PATH", dir);
    vi.stubEnv("MARKETING_GMAIL_CDP_URL", url);
    const draft = { account: "fixture@example.test", to: "recipient@example.test", subject: "Fixture", text: "Fixture" };
    await expect(openGmailDraft(draft)).resolves.toBeUndefined();
    vi.stubEnv("MARKETING_GMAIL_CDP_URL", "https://remote.example.test");
    await expect(openGmailDraft(draft)).rejects.toThrow("loopback");
  });

  test("a passive check follows the configured local browser identity and ignores other HTTP services", async () => {
    const paths: string[] = [];
    let browser: string | null = "chrome-first";
    const server = await serveHttp({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        const url = new URL(req.url);
        paths.push(url.pathname);
        return Response.json(browser ? { webSocketDebuggerUrl: `ws://${url.host}/devtools/browser/${browser}` } : { ok: true });
      },
    });
    onTestFinished(() => server.stop());
    const home = await mkdtemp(join(tmpdir(), "gmail-readiness-"));
    onTestFinished(() => rm(home, { force: true, recursive: true }));
    const account = "fixture@example.test";
    const adapter = new GmailLocalAdapter({
      account, cdpUrl: server.url.href, env: { NODE_ENV: "test", HOME: home, PATH: home, MARKETING_GMAIL_DRIVER: "playwright_cdp" },
    });
    expect(await adapter.getStatus()).toMatchObject({ status: "unchecked", cdpReachable: true, cdpConnected: false, checkedAt: null });
    browser = null;
    expect(await adapter.getStatus({ probeBrowser: true })).toMatchObject({ status: "local_chrome_required", cdpReachable: false });
    browser = "chrome-next";
    expect(await adapter.getStatus()).toMatchObject({ status: "unchecked", cdpReachable: true });
    expect(paths).toEqual(["/json/version", "/json/version", "/json/version"]);
    const withoutUvx = new GmailLocalAdapter({ account, cdpUrl: server.url.href, env: { NODE_ENV: "test", HOME: home, PATH: home } });
    expect(await withoutUvx.getStatus({ probeBrowser: true })).toMatchObject({ status: "uvx_missing", uvxAvailable: false, cdpReachable: true });
  });

  test.skipIf(process.platform === "win32")("recognizes Chrome with HTTP discovery disabled only while its profile and port are live", async () => {
    const home = await mkdtemp(join(tmpdir(), "gmail-profile-"));
    onTestFinished(() => rm(home, { force: true, recursive: true }));
    const profile = join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome");
    await mkdir(profile, { recursive: true });
    const server = await serveHttp({
      hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 404 }),
    });
    onTestFinished(() => server.stop());
    const activePort = join(profile, "DevToolsActivePort");
    await writeFile(activePort, `${server.port}\n/devtools/browser/fake\n`);
    const adapter = new GmailLocalAdapter({
      env: { NODE_ENV: "test", HOME: home, PATH: home }, account: "fixture@example.test",
    });
    expect((await adapter.getStatus()).cdpReachable).toBe(false);
    await symlink(`test-${process.pid}`, join(profile, "SingletonLock"));
    await writeFile(activePort, `${server.port}\n/devtools/browser/current\n`);
    expect((await adapter.getStatus()).cdpReachable).toBe(true);
    await server.stop();
    expect((await adapter.getStatus()).cdpReachable).toBe(false);
  });

  test("both browser drivers find the verified Gmail account in slot six beyond a signed-out slot and close their check tab", async (t) => {
    const available = spawnSync("uvx", ["--offline", "--from", "browser-use==1.0.9", "python", "-c", "import browser_harness"], { timeout: 10_000 });
    if (available.status !== 0) {
      t.skip("The pinned Browser Use package is unavailable in the local uv cache.");
      return;
    }
    const { chromium } = (await import(
      new URL("../../../packages/ui/node_modules/playwright/index.mjs", import.meta.url).href
    )) as {
      chromium: {
        launchPersistentContext(
          userDataDir: string,
          options?: { args?: string[] },
        ): Promise<{ pages(): unknown[]; close(): Promise<void> }>;
      };
    };
    const profile = await mkdtemp(join(tmpdir(), "gmail-browser-fixture-"));
    onTestFinished(() => rm(profile, { recursive: true, force: true }));
    const context = await chromium.launchPersistentContext(profile, { args: ["--remote-debugging-port=0"] });
    onTestFinished(() => context.close());
    const paths: string[] = [];
    const server = await serveHttp({
      hostname: "127.0.0.1", port: 0, fetch(req) {
        const url = new URL(req.url);
        paths.push(url.pathname);
        if (url.pathname === "/mail/u/2/") return Response.redirect(new URL("/signin", url));
        const email = url.pathname === "/mail/u/6/" ? "fixture@example.test" : "other@example.test";
        return new Response(`<h1>Settings</h1><a aria-label="Google Account: Fixture (${email})">Account</a><p>fixture@example.test · 2-step verification</p>`, {
          headers: { "content-type": "text/html" },
        });
      },
    });
    onTestFinished(() => server.stop());
    const [port] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
    for (const driver of ["browser_use", "playwright_cdp"]) {
      paths.length = 0;
      const adapter = new GmailLocalAdapter({
        account: "fixture@example.test", baseUrl: server.url.origin,
        cdpUrl: `http://127.0.0.1:${port}`, env: { NODE_ENV: "test", MARKETING_GMAIL_DRIVER: driver },
      });
      const tabsBefore = context.pages().length;
      expect(await adapter.getStatus()).toMatchObject({ status: "unchecked", cdpConnected: false, cdpReachable: true });
      expect(paths).toEqual([]);
      expect(await adapter.getStatus({ probeBrowser: true })).toMatchObject({ status: "ready", ok: true, cdpConnected: true, accountIndex: 6 });
      expect(context.pages()).toHaveLength(tabsBefore);
      expect(paths.filter(path => path !== "/favicon.ico")).toEqual([
        "/mail/", "/mail/u/0/", "/mail/u/1/", "/mail/u/2/", "/signin", "/mail/u/3/", "/mail/u/4/", "/mail/u/5/", "/mail/u/6/",
      ]);
    }
  });
});
