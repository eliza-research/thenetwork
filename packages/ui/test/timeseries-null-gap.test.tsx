import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TimeSeriesChart } from "../src/components/console/TimeSeriesChart.tsx";

const KEYS = ["window", "document", "navigator", "location", "history", "HTMLElement", "SVGElement", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "FocusEvent", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"] as const;

describe("TimeSeriesChart missing buckets", () => {
  let cleanup: () => void;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const win = new Window({ url: "https://ntwrk.party/" });
    const saved = KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    const values: Record<string, unknown> = {
      window: win, document: win.document, navigator: win.navigator, location: win.location,
      history: win.history, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node,
      Event: win.Event, MouseEvent: win.MouseEvent, PointerEvent: win.PointerEvent,
      KeyboardEvent: win.KeyboardEvent, FocusEvent: win.FocusEvent,
      requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
      cancelAnimationFrame: () => {}, getComputedStyle: win.getComputedStyle.bind(win),
    };
    for (const key of KEYS) Object.defineProperty(globalThis, key, { value: values[key], writable: true, configurable: true });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, writable: true, configurable: true });
    cleanup = () => {
      void win.happyDOM.close();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      if (actPrev) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actPrev);
      else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    cleanup();
  });

  it("does not draw a line or area across a null bucket", () => {
    act(() => {
      root.render(
        <TimeSeriesChart
          label="Daily meetings"
          variant="area"
          labels={["May 01", "May 02", "May 03", "May 04"]}
          series={[{ id: "m", label: "Meetings", values: [10, null, 30, 40] }]}
        />,
      );
    });
    // Only the consecutive May 03 -> May 04 run is a line; the lone May 01 point is a dot.
    const polylines = [...container.querySelectorAll("polyline")];
    expect(polylines).toHaveLength(1);
    const points = polylines[0]!.getAttribute("points") ?? "";
    expect(points).toContain("436.0,");
    expect(points).toContain("624.0,");
    expect(points).not.toContain("60.0,");
    expect(container.querySelectorAll("polygon")).toHaveLength(1);
    const dots = [...container.querySelectorAll('circle[r="4"]')];
    expect(dots).toHaveLength(1);
    expect(dots[0]!.getAttribute("cx")).toBe("60");
  });
});
