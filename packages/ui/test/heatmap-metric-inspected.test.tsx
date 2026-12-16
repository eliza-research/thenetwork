import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HeatmapGrid } from "../src/components/console/HeatmapGrid.tsx";

function installDom(): () => void {
  const win = new Window({ url: "https://example.test/" });
  const keys = ["window", "document", "navigator", "location", "history", "HTMLElement", "HTMLButtonElement", "Node", "Event", "MouseEvent", "KeyboardEvent", "getComputedStyle"] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const values: Record<string, unknown> = {
    window: win, document: win.document, navigator: win.navigator, location: win.location,
    history: win.history, HTMLElement: win.HTMLElement, HTMLButtonElement: win.HTMLButtonElement,
    Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent, KeyboardEvent: win.KeyboardEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
  };
  for (const key of keys) Object.defineProperty(globalThis, key, { value: values[key], writable: true, configurable: true });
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

const grid = (peak: number) =>
  Array.from({ length: 7 }, (_, day) => Array.from({ length: 24 }, (_, hour) => (day === 2 && hour === 5 ? peak : 1)));

describe("HeatmapGrid metric switch", () => {
  let cleanup: () => void;
  beforeEach(() => { cleanup = installDom(); });
  afterEach(() => cleanup());

  it("clears the inspected cell when the metric changes", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <HeatmapGrid
          metrics={[
            { key: "a", label: "Alpha", values: grid(10) },
            { key: "b", label: "Beta", values: grid(99) },
          ]}
        />,
      );
    });
    const cell = container.querySelector<HTMLButtonElement>('[aria-label="Tue 03:00: 1"]');
    expect(cell).not.toBeNull();
    await act(async () => { cell?.focus(); });
    expect(container.textContent).toContain("Cell");
    const beta = [...container.querySelectorAll("button")].find((b) => b.textContent === "Beta");
    expect(beta).toBeDefined();
    await act(async () => { beta?.click(); });
    expect(container.textContent).toContain("Peak");
    expect(container.textContent).toContain("99");
    await act(async () => root.unmount());
  });
});
