import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RevealControl } from "../src/components/console/RevealControl.tsx";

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


describe("RevealControl minutes while sending", () => {
  let cleanupDom: () => void; let container: HTMLDivElement; let root: Root;
  beforeEach(() => { cleanupDom = installDom(); container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => { root.unmount(); }); vi.unstubAllGlobals(); cleanupDom(); });

  const props = (phase: "RevealDrafting" | "RevealSending") => ({
    reveal: { phase, reasonReady: true, minutes: 5 }, canStart: false, canSubmit: phase === "RevealDrafting",
    reason: "checking a report", onReasonChange: () => {}, onMinutesChange: () => {}, onStart: () => {},
    onSubmit: () => {}, onCancel: () => {}, onEnd: () => {},
  });
  it("disables the minutes select while the reveal is sending", () => {
    act(() => { root.render(<RevealControl {...props("RevealSending")} />); });
    const trigger = container.querySelector<HTMLElement>('[aria-label="Minutes"]');
    expect(trigger).not.toBeNull();
    expect((trigger as HTMLButtonElement).disabled || trigger?.getAttribute("data-disabled") !== null || trigger?.getAttribute("aria-disabled") === "true").toBe(true);
  });
  it("leaves the minutes select enabled while drafting", () => {
    act(() => { root.render(<RevealControl {...props("RevealDrafting")} />); });
    const trigger = container.querySelector<HTMLElement>('[aria-label="Minutes"]');
    expect(trigger).not.toBeNull();
    expect((trigger as HTMLButtonElement).disabled).toBeFalsy();
  });
});
