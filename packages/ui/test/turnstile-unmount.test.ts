import { afterEach, describe, expect, test, vi } from "vitest";
import { mountTurnstile } from "../src/api/turnstile.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("turnstile unmount", () => {
  test("cleanup is idempotent and widget callbacks after cleanup are ignored", async () => {
    let options: Record<string, unknown> = {};
    const render = vi.fn((_el: unknown, opts: Record<string, unknown>) => { options = opts; return "widget-1"; });
    const remove = vi.fn();
    const doc = {
      querySelector: () => ({ content: "http://localhost:4445/turnstile/v0/api.js" }),
      defaultView: { location: { hostname: "localhost" } },
      createElement: () => ({}),
      head: { append: (script: { onload?: () => void }) => queueMicrotask(() => script.onload?.()) },
    };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { turnstile: { render, remove } });
    const element = { ownerDocument: doc } as unknown as HTMLElement;
    const callbacks = { onPassed: vi.fn(), onFailed: vi.fn(), onExpired: vi.fn() };

    const cleanup = mountTurnstile(element, "site-key", callbacks);
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    (options.callback as (token: string) => void)("token-1");
    expect(callbacks.onPassed).toHaveBeenCalledWith("token-1");

    cleanup();
    cleanup();
    expect(remove).toHaveBeenCalledTimes(1);
    (options.callback as (token: string) => void)("token-2");
    (options["expired-callback"] as () => void)();
    (options["error-callback"] as () => void)();
    expect(callbacks.onPassed).toHaveBeenCalledTimes(1);
    expect(callbacks.onExpired).not.toHaveBeenCalled();
    expect(callbacks.onFailed).not.toHaveBeenCalled();
  });
});
