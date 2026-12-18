import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchBox } from "../src/components/console/SearchBox.tsx";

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
    "Element",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "FocusEvent",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
    "ResizeObserver",
    "MutationObserver",
    "DOMRect",
  ] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const source = win as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = key === "requestAnimationFrame"
      ? (cb: FrameRequestCallback) => { cb(0); return 1; }
      : key === "cancelAnimationFrame"
        ? () => {}
        : key === "getComputedStyle"
          ? win.getComputedStyle.bind(win)
          : source[key];
    if (value !== undefined) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  if (!("ResizeObserver" in globalThis) || typeof (globalThis as Record<string, unknown>).ResizeObserver !== "function") {
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: class { observe() {} unobserve() {} disconnect() {} },
      writable: true,
      configurable: true,
    });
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

describe("SearchBox IME composition", () => {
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

  it("an Enter that confirms an IME composition does not open a hit, a plain Enter does", () => {
    const onPick = vi.fn();
    act(() => {
      root.render(
        <SearchBox
          value="maya"
          onValueChange={() => {}}
          groups="NamesAndPlaces"
          hits={[{ key: "m1", label: "Maya" }]}
          onPick={onPick}
        />,
      );
    });
    const input = container.querySelector("input");
    expect(input).not.toBeNull();

    const composingEnter = new window.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => {
      input!.dispatchEvent(composingEnter);
    });
    expect(onPick).not.toHaveBeenCalled();
    expect(composingEnter.defaultPrevented).toBe(false);

    const plainEnter = new window.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input!.dispatchEvent(plainEnter);
    });
    expect(onPick).toHaveBeenCalledExactlyOnceWith({ key: "m1", label: "Maya" });
  });
});
