import { expect, test, vi } from "vitest";
import { Window } from "happy-dom";
import { installDom } from "./dom.ts";

test("graph wheel zoom normalises line and page deltas to pixels", async () => {
  const window = new Window({ url: "http://127.0.0.1/" });
  const restoreDom = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const makeCtx = () => new Proxy(function () {}, {
    get: (_t, p) => {
      if (p === "canvas") return window.document.createElement("canvas");
      if (p === "measureText") return () => ({ width: 0 });
      if (p === "getImageData") return () => ({ data: [] });
      if (p === "createLinearGradient" || p === "createRadialGradient" || p === "createPattern") return () => ({ addColorStop() {} });
      return (..._a: unknown[]) => undefined;
    },
    set: () => true,
    apply: () => undefined,
  });
  window.HTMLCanvasElement.prototype.getContext = (function () {
    return makeCtx() as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof window.HTMLCanvasElement.prototype.getContext;
  const canvasEl = window.document.createElement("canvas");
  window.document.body.append(canvasEl);
  const canvas = canvasEl as unknown as HTMLCanvasElement;
  canvas.getBoundingClientRect = () => ({ width: 600, height: 400, top: 0, left: 0, right: 600, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
  canvas.setPointerCapture = vi.fn<(_pointerId: number) => void>();
  const { GraphView } = await import("../web/graph.ts");
  const graph = new GraphView(canvas);
  const internal = graph as unknown as { view: { x: number; y: number; k: number } };
  const wheel = (deltaY: number, deltaMode: number) => {
    internal.view = { x: 0, y: 0, k: 1 };
    canvas.dispatchEvent(Object.assign(new window.Event("wheel", { cancelable: true }), { deltaY, deltaMode, offsetX: 0, offsetY: 0 }) as unknown as Event);
    return internal.view.k;
  };
  try {
    // Three lines (a Firefox wheel notch) zoom like the 48 pixels they stand for.
    expect(wheel(-3, 1)).toBeCloseTo(wheel(-48, 0));
    expect(wheel(-3, 1)).toBeGreaterThan(1.07);
    // One page is the canvas height in pixels.
    expect(wheel(-1, 2)).toBeCloseTo(wheel(-400, 0));
    // Pixel deltas are unchanged.
    expect(wheel(-100, 0)).toBeCloseTo(Math.exp(0.15));
  } finally {
    graph.destroy();
    await window.happyDOM.close();
    restoreDom();
  }
});
