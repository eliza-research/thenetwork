import { describe, expect, test, vi } from "vitest";
import { observeMapSize } from "../web/map-size.ts";

describe("observeMapSize", () => {
  test("invalidates only when the container size actually changes", () => {
    let notify = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { notify = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      const container = { clientWidth: 960, clientHeight: 660 };
      const invalidate = vi.fn();
      const stop = observeMapSize(container as unknown as HTMLElement, invalidate);
      notify();
      expect(invalidate).not.toHaveBeenCalled();
      container.clientHeight = 350;
      notify();
      expect(invalidate).toHaveBeenCalledOnce();
      notify();
      expect(invalidate).toHaveBeenCalledOnce();
      container.clientHeight = 0;
      notify();
      expect(invalidate).toHaveBeenCalledOnce();
      container.clientHeight = 660;
      notify();
      expect(invalidate).toHaveBeenCalledTimes(2);
      stop();
      container.clientHeight = 350;
      notify();
      expect(invalidate).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
