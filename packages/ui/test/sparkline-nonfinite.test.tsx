import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Sparkline } from "../src/components/console/Sparkline.tsx";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.party/" });
  const keys = ["window", "document", "navigator", "HTMLElement", "SVGElement", "Node", "Event"] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const values: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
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

describe("Sparkline non-finite samples", () => {
  let cleanupDom: () => void;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    cleanupDom = installDom();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    cleanupDom();
  });

  const render = (points: number[], target?: number) => {
    act(() => {
      root.render(<Sparkline points={points} target={target} label="Trend" />);
    });
    return container.querySelector("polyline")?.getAttribute("points") ?? "";
  };

  it("keeps the finite samples around a NaN gap at their own scale", () => {
    expect(render([1, Number.NaN, 3])).toBe("0.0,28.0 120.0,4.0");
  });

  it("keeps the finite samples around an infinite gap at their own scale", () => {
    expect(render([1, Number.POSITIVE_INFINITY, 3])).toBe("0.0,28.0 120.0,4.0");
  });

  it("ignores a non-finite target instead of blanking the line", () => {
    expect(render([1, 2, 3], Number.NaN)).toBe("0.0,28.0 60.0,16.0 120.0,4.0");
    expect(container.querySelector("line")).toBeNull();
  });

  it("still draws finite points and a finite target as before", () => {
    expect(render([1, 2, 3], 2)).toBe("0.0,28.0 60.0,16.0 120.0,4.0");
    expect(container.querySelector("line")).not.toBeNull();
  });
});
