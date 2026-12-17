import { describe, expect, test, vi } from "vitest";
import { observeMapSize } from "../web/map-size.ts";

describe("observeMapSize", () => {
  test("a notification at the size the map already has does not invalidate", () => {
    let notify = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { notify = callback; }
      observe() {}
      disconnect = disconnect;
    });
    try {
      const el = { clientWidth: 960, clientHeight: 660 } as HTMLElement;
      const invalidate = vi.fn();
      const stop = observeMapSize(el, invalidate);
      notify();
      notify();
      expect(invalidate).not.toHaveBeenCalled();
      (el as { clientHeight: number }).clientHeight = 350;
      notify();
      expect(invalidate).toHaveBeenCalledOnce();
      notify();
      expect(invalidate).toHaveBeenCalledOnce();
      stop();
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
