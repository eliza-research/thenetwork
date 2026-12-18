// spec/browserJoin.md, "The page sends a number only when it is valid and the security check passed"
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountTurnstile } from "../src/api/turnstile.ts";

const STORY = `spec/browserJoin.md, "The page sends a number only when it is valid and the security check passed"`;

interface FakeScript {
  src: string;
  async: boolean;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  remove: () => void;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe(`turnstile script retry (${STORY})`, () => {
  it("a failed script load does not poison the next mount", async () => {
    const scripts: FakeScript[] = [];
    const fakeDocument = {
      querySelector: () => null,
      defaultView: { location: { hostname: "example.test" } },
      createElement: () => {
        const script: FakeScript = {
          src: "",
          async: false,
          onload: null,
          onerror: null,
          remove: vi.fn(),
        };
        scripts.push(script);
        return script;
      },
      head: { append: () => undefined },
    };
    const fakeWindow: { turnstile?: unknown } = {};
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", fakeWindow);
    const element = { ownerDocument: fakeDocument } as unknown as HTMLElement;
    const onFailed = vi.fn();
    const callbacks = { onPassed: vi.fn(), onFailed, onExpired: vi.fn() };

    mountTurnstile(element, "site-key", callbacks);
    expect(scripts).toHaveLength(1);
    scripts[0]?.onerror?.();
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
    expect(scripts[0]?.remove).toHaveBeenCalledTimes(1);

    const render = vi.fn(() => "widget-1");
    fakeWindow.turnstile = { render, remove: vi.fn() };
    mountTurnstile(element, "site-key", callbacks);
    expect(scripts).toHaveLength(2);
    scripts[1]?.onload?.();
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it("a render that throws reports failure through onFailed", async () => {
    vi.resetModules();
    const { mountTurnstile: mountFresh } = await import("../src/api/turnstile.ts");
    const scripts: FakeScript[] = [];
    const fakeDocument = {
      querySelector: () => null,
      defaultView: { location: { hostname: "example.test" } },
      createElement: () => {
        const script: FakeScript = { src: "", async: false, onload: null, onerror: null, remove: vi.fn() };
        scripts.push(script);
        return script;
      },
      head: { append: () => undefined },
    };
    const fakeWindow = {
      turnstile: {
        render: () => {
          throw new Error("invalid sitekey");
        },
        remove: vi.fn(),
      },
    };
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", fakeWindow);
    const element = { ownerDocument: fakeDocument } as unknown as HTMLElement;
    const onFailed = vi.fn();
    mountFresh(element, "site-key", { onPassed: vi.fn(), onFailed, onExpired: vi.fn() });
    expect(scripts).toHaveLength(1);
    scripts[0]?.onload?.();
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
  });
  it("a widget render failure releases the form and permits a retry", async () => {
    const render = vi.fn(() => "widget-retry").mockImplementationOnce(() => {
      throw new Error("render failed");
    });
    const remove = vi.fn();
    const doc = {
      querySelector: () => ({ content: "http://localhost:4444/turnstile/v0/api.js" }),
      defaultView: { location: { hostname: "localhost" } },
      createElement: () => ({}),
      head: { append: (script: FakeScript) => queueMicrotask(() => script.onload?.()) },
    };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { turnstile: { render, remove } });
    const element = { ownerDocument: doc } as unknown as HTMLElement;
    const callbacks = { onPassed: vi.fn(), onFailed: vi.fn(), onExpired: vi.fn() };
    const unmount = mountTurnstile(element, "site-key", callbacks);
    await vi.waitFor(() => expect(callbacks.onFailed).toHaveBeenCalledTimes(1));
    expect(callbacks.onPassed).not.toHaveBeenCalled();
    unmount();
    expect(remove).not.toHaveBeenCalled();
    const cleanup = mountTurnstile(element, "site-key", callbacks);
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
    cleanup();
    expect(remove).toHaveBeenCalledWith("widget-retry");
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
  });
});
