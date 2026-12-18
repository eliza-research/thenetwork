import { afterEach, describe, expect, test, vi } from "vitest";
import { mountTurnstile } from "../src/api/turnstile.ts";

interface FakeScript {
  src: string;
  async: boolean;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  remove: () => void;
}

function stubDom() {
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
  const fakeWindow: { turnstile?: unknown } = {};
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
  return { scripts, fakeWindow, element: { ownerDocument: fakeDocument } as unknown as HTMLElement };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mountTurnstile site key", () => {
  test("a blank site key fails the check without loading the script", async () => {
    const { scripts, element } = stubDom();
    const onFailed = vi.fn();
    mountTurnstile(element, "  ", { onPassed: vi.fn(), onFailed, onExpired: vi.fn() });
    expect(scripts).toHaveLength(0);
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
  });

  test("a padded site key renders with the trimmed key", async () => {
    const { scripts, fakeWindow, element } = stubDom();
    const render = vi.fn(() => "widget-1");
    fakeWindow.turnstile = { render, remove: vi.fn() };
    mountTurnstile(element, " site-key ", { onPassed: vi.fn(), onFailed: vi.fn(), onExpired: vi.fn() });
    expect(scripts).toHaveLength(1);
    scripts[0]?.onload?.();
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    expect(render.mock.calls[0]?.[1]).toMatchObject({ sitekey: "site-key" });
  });
});
