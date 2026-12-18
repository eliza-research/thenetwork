// spec/browserJoin.md, "The page sends a number only when it is valid and the security check passed"
import { afterEach, describe, expect, it, vi } from "vitest";
import { TURNSTILE_LOAD_TIMEOUT_MS, mountTurnstile } from "../src/api/turnstile.ts";

const STORY = `spec/browserJoin.md, "The page sends a number only when it is valid and the security check passed"`;

interface FakeScript {
  src: string;
  async: boolean;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  remove: () => void;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe(`turnstile script load timeout (${STORY})`, () => {
  it("a script that neither loads nor errors fails the check, and a retry can still mount", async () => {
    vi.useFakeTimers();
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
    const render = vi.fn(() => "widget-1");
    const fakeWindow: { turnstile?: unknown } = {};
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", fakeWindow);
    const element = { ownerDocument: fakeDocument } as unknown as HTMLElement;
    const callbacks = { onPassed: vi.fn(), onFailed: vi.fn(), onExpired: vi.fn() };

    mountTurnstile(element, "site-key", callbacks);
    expect(scripts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(TURNSTILE_LOAD_TIMEOUT_MS - 1);
    expect(callbacks.onFailed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
    expect(scripts[0]?.remove).toHaveBeenCalledTimes(1);

    // A late load of the timed-out script must not mount a widget after the failure.
    fakeWindow.turnstile = { render, remove: vi.fn() };
    scripts[0]?.onload?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(render).not.toHaveBeenCalled();

    // The timed-out load does not poison the cache: the next mount loads again.
    mountTurnstile(element, "site-key", callbacks);
    expect(scripts).toHaveLength(2);
    scripts[1]?.onload?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(render).toHaveBeenCalledTimes(1);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
  });
});
