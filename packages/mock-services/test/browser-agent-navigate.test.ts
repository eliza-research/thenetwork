import { describe, expect, it } from "vitest";
import {
  BrowserAgentRunner,
  type PlaywrightBrowserLike,
  type PlaywrightContextLike,
  type PlaywrightFrameLike,
  type PlaywrightLocatorLike,
  type PlaywrightPageLike,
  type PlaywrightResponseLike,
} from "@vibestack/thenetwork/browser-agent.ts";
import { TwinExternalLeakError } from "@vibestack/thenetwork/twin-fetch.ts";

function makeLocator(): PlaywrightLocatorLike {
  const loc: PlaywrightLocatorLike = {
    first: () => loc,
    count: async () => 0,
    click: async () => {},
    fill: async () => {},
    selectOption: async () => [],
    textContent: async () => "",
    getAttribute: async () => null,
    ariaSnapshot: async () => "",
    locator: () => loc,
  };
  return loc;
}

function makeFakeBrowser(opts: {
  gotoImpl: (url: string, attempt: number) => Promise<PlaywrightResponseLike | null>;
  currentUrl?: () => string;
  onWaitForEvent?: (event: string, options?: unknown) => void;
  onWaitForLoadState?: (state?: string) => void;
  onRouteRegistered?: (
    handler: (route: {
      request(): { url(): string; resourceType(): string };
      continue(): Promise<void>;
      abort(errorCode?: string): Promise<void>;
      fetch(o?: { maxRedirects?: number }): Promise<{
        status(): number;
        headers(): Record<string, string>;
        dispose?(): Promise<void>;
      }>;
      fulfill(o: { response: unknown }): Promise<void>;
    }) => Promise<void> | void,
  ) => void;
}): PlaywrightBrowserLike {
  let gotoCount = 0;
  let urlNow = "about:blank";
  const mainFrame: PlaywrightFrameLike = { url: () => (opts.currentUrl ? opts.currentUrl() : urlNow) };
  const locator = makeLocator();

  const page: PlaywrightPageLike = {
    async goto(url) {
      gotoCount += 1;
      const res = await opts.gotoImpl(url, gotoCount);
      urlNow = url;
      return res;
    },
    url: () => (opts.currentUrl ? opts.currentUrl() : urlNow),
    title: async () => "Test",
    content: async () => "<html><body></body></html>",
    locator: () => locator,
    getByRole: () => locator,
    getByLabel: () => locator,
    getByText: () => locator,
    keyboard: { press: async () => {} },
    mainFrame: () => mainFrame,
    async waitForEvent(event, optionsOrPredicate) {
      opts.onWaitForEvent?.(event, optionsOrPredicate);
      return mainFrame;
    },
    async waitForLoadState(state) {
      opts.onWaitForLoadState?.(state);
    },
    async evaluate() {
      return undefined as never;
    },
    async close() {},
  };

  const context: PlaywrightContextLike = {
    newPage: async () => page,
    async route(_pattern, handler) {
      opts.onRouteRegistered?.(handler as never);
    },
    async close() {},
  };

  return {
    newContext: async () => context,
    async close() {},
  };
}

describe("BrowserAgentRunner.browser_navigate interruption recovery", () => {
  it("recovers when chrome-error://chromewebdata/ and same-URL competing navigation interrupt goto", async () => {
    const targetUrl = "http://127.0.0.1:49999/redir-subresource-page";
    const loadStateWaits: Array<string | undefined> = [];
    const browser = makeFakeBrowser({
      gotoImpl: async (url, attempt) => {
        if (attempt === 1) {
          throw new Error(
            `page.goto: Navigation to "${url}" is interrupted by another navigation to "chrome-error://chromewebdata/"`,
          );
        }
        if (attempt === 2) {
          throw new Error(
            `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`,
          );
        }
        return { status: () => 200, url: () => url, headers: () => ({}) };
      },
      onWaitForLoadState: (state) => {
        loadStateWaits.push(state);
      },
    });

    const runner = await BrowserAgentRunner.launch({ browser, strict: true });
    try {
      const res = await runner.browser_navigate(targetUrl);
      expect(res).toMatchObject({ ok: true, status: "ok", httpStatus: 200, url: targetUrl });
      expect(loadStateWaits).toEqual(["domcontentloaded", "domcontentloaded"]);
    } finally {
      await runner.close();
    }
  });

  it("does not retry when interrupted by navigation to a different URL", async () => {
    const targetUrl = "http://127.0.0.1:49999/start";
    let attempts = 0;
    const browser = makeFakeBrowser({
      gotoImpl: async (url) => {
        attempts += 1;
        throw new Error(
          `page.goto: Navigation to "${url}" is interrupted by another navigation to "http://127.0.0.1:49999/other"`,
        );
      },
    });

    const runner = await BrowserAgentRunner.launch({ browser, strict: true });
    try {
      await expect(runner.browser_navigate(targetUrl)).rejects.toThrow(
        'interrupted by another navigation to "http://127.0.0.1:49999/other"',
      );
      expect(attempts).toBe(1);
    } finally {
      await runner.close();
    }
  });

  it("waits for main-frame framenavigated and domcontentloaded after a blocked external 302", async () => {
    const targetUrl = "http://127.0.0.1:49999/redir-ext";
    const events: string[] = [];
    let routeHandler:
      | ((route: {
          request(): { url(): string; resourceType(): string };
          continue(): Promise<void>;
          abort(errorCode?: string): Promise<void>;
          fetch(o?: { maxRedirects?: number }): Promise<{
            status(): number;
            headers(): Record<string, string>;
            dispose?(): Promise<void>;
          }>;
          fulfill(o: { response: unknown }): Promise<void>;
        }) => Promise<void> | void)
      | undefined;

    const browser = makeFakeBrowser({
      currentUrl: () => "about:blank",
      onRouteRegistered: (h) => {
        routeHandler = h;
      },
      gotoImpl: async (url) => {
        await routeHandler?.({
          request: () => ({ url: () => url, resourceType: () => "document" }),
          continue: async () => {},
          abort: async () => {},
          fetch: async () => ({
            status: () => 302,
            headers: () => ({ location: "http://example.invalid/leaked-via-302" }),
            dispose: async () => {},
          }),
          fulfill: async () => {},
        });
        throw new Error("net::ERR_BLOCKED_BY_CLIENT");
      },
      onWaitForEvent: (event) => {
        events.push(`event:${event}`);
      },
      onWaitForLoadState: (state) => {
        events.push(`load:${state}`);
      },
    });

    const runner = await BrowserAgentRunner.launch({ browser, strict: true });
    try {
      await expect(runner.browser_navigate(targetUrl)).rejects.toBeInstanceOf(TwinExternalLeakError);
      expect(events).toEqual(["event:framenavigated", "load:domcontentloaded"]);
    } finally {
      await runner.close();
    }
  });
});
