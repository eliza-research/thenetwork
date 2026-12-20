import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimeSeriesChart } from "../src/components/console/TimeSeriesChart.tsx";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.party/" });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "history",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLFormElement",
    "SVGElement",
    "Node",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "FocusEvent",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
  ] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const values: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    location: win.location,
    history: win.history,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLFormElement: win.HTMLFormElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: win.PointerEvent,
    KeyboardEvent: win.KeyboardEvent,
    FocusEvent: win.FocusEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
    getComputedStyle: win.getComputedStyle.bind(win),
  };
  for (const key of keys) {
    Object.defineProperty(globalThis, key, { value: values[key], writable: true, configurable: true });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, writable: true, configurable: true });
  return () => {
    void win.happyDOM.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    if (actPrev) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actPrev);
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  };
}


describe("TimeSeriesChart all-negative series", () => {
  let cleanupDom: () => void; let container: HTMLDivElement; let root: Root;
  beforeEach(() => { cleanupDom = installDom(); container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => { root.unmount(); }); vi.unstubAllGlobals(); cleanupDom(); });

  it("draws bars from a zero baseline at the top of the plot, not above it", () => {
    act(() => { root.render(<TimeSeriesChart labels={["a", "b"]} series={[{ id: "s", label: "S", values: [-10, -5] }]} variant="bar" />); });
    const bars = [...container.querySelectorAll("svg rect")].filter((r) => !r.getAttribute("class")?.includes("fill-transparent"));
    expect(bars).toHaveLength(2);
    for (const bar of bars) {
      const y = Number(bar.getAttribute("y")); const h = Number(bar.getAttribute("height"));
      expect(y).toBeGreaterThanOrEqual(12);
      expect(y + h).toBeLessThanOrEqual(192.5);
    }
  });
  it("still draws a positive series inside the plot", () => {
    act(() => { root.render(<TimeSeriesChart labels={["a", "b"]} series={[{ id: "s", label: "S", values: [5, 10] }]} variant="bar" />); });
    const bars = [...container.querySelectorAll("svg rect")].filter((r) => !r.getAttribute("class")?.includes("fill-transparent"));
    expect(bars).toHaveLength(2);
    for (const bar of bars) expect(Number(bar.getAttribute("y"))).toBeGreaterThanOrEqual(12);
  });
});
