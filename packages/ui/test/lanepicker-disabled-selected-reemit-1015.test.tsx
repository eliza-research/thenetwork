import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, test } from "vitest";
import { LanePicker } from "../src/components/LanePicker.tsx";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.party/join" });
  const keys = ["window", "document", "navigator", "location", "history", "HTMLElement", "HTMLInputElement", "Node", "Event", "MouseEvent", "getComputedStyle"] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const values: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    location: win.location,
    history: win.history,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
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
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  };
}

describe("LanePicker restricted lane in the selection", () => {
  test("toggling another lane does not re-emit a lane that became restricted", async () => {
    const cleanup = installDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const changes: string[][] = [];
    try {
      // Dating was picked, then a minor birthdate restricted it: it renders
      // unchecked, and toggling Friends must not send it back out.
      await act(async () => {
        root.render(
          <LanePicker selected={["love", "friendship"]} minorOnly onChange={(domains) => changes.push(domains)} />,
        );
      });
      const friends = container.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]');
      expect(friends).not.toBeNull();
      await act(async () => {
        friends!.click();
      });
      expect(changes).toEqual([[]]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      cleanup();
    }
  });
});
