import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewActions } from "../src/components/console/ReviewCard.tsx";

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


describe("ReviewActions note Enter while loading", () => {
  let cleanupDom: () => void; let container: HTMLDivElement; let root: Root;
  beforeEach(() => { cleanupDom = installDom(); container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => { root.unmount(); }); vi.unstubAllGlobals(); cleanupDom(); });

  const props = (loading: boolean, onReject: (code: string) => void) => ({
    ctl: { cardKey: "k", revision: 1, mode: "RejectReview" as const, noteNeeded: true },
    reasons: [{ code: "other", label: "Other" }], swaps: [], alternates: 0, edits: [], plan: "",
    note: "spam", onNoteChange: () => {}, onEditChange: () => {}, onPlanChange: () => {},
    onApprove: () => {}, onToggleMode: () => {}, onLeaveMode: () => {}, onReject, onReroll: () => {}, loading,
  });
  it("does not submit a second reject from the keyboard while a decision is loading", () => {
    const onReject = vi.fn();
    act(() => { root.render(<ReviewActions {...props(true, onReject)} />); });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Note"]');
    act(() => { input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onReject).not.toHaveBeenCalled();
  });
  it("still submits the reject on Enter when nothing is loading", () => {
    const onReject = vi.fn();
    act(() => { root.render(<ReviewActions {...props(false, onReject)} />); });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Note"]');
    act(() => { input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onReject).toHaveBeenCalledTimes(1);
  });
});
