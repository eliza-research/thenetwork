import { act, createElement } from "react";
import { Window } from "happy-dom";
import { expect, test, vi } from "vitest";
import { installDom } from "./dom.ts";

vi.mock("../web/map.ts", () => ({
  MapView: class { destroy() {} },
}));

test("a late answer for the first lookup does not open that person over the second lookup", async () => {
  const window = new Window({ url: "http://localhost/" });
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator, location: window.location,
    history: window.history, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    CustomEvent: window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const { store } = await import("../web/store.ts");
  const { PersonLookup } = await import("../web/apps.tsx");

  const pending = new Map<string, (value: unknown) => void>();
  const find = vi.spyOn(store, "findPerson").mockImplementation((id: string) =>
    new Promise(resolve => { pending.set(id, resolve as (value: unknown) => void); }) as ReturnType<typeof store.findPerson>);
  const open = vi.spyOn(store, "openPerson").mockImplementation(() => {});

  const box = window.document.createElement("div");
  window.document.body.appendChild(box);
  const root = createRoot(box as unknown as HTMLElement);
  const submit = async (memberId: string) => {
    const input = box.querySelector('input[placeholder="Member id or person id"]') as unknown as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, memberId);
      input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
    const form = box.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
    });
  };
  try {
    await act(async () => root.render(createElement(PersonLookup)));
    await submit("member-1");
    await submit("member-2");
    expect(find.mock.calls.map(([id]) => id)).toEqual(["member-1", "member-2"]);

    // The second lookup answers first, then the first lookup's late answer lands.
    await act(async () => { pending.get("member-2")!({ status: 200, data: { personId: "person-2" }, error: "" }); });
    expect(open.mock.calls).toEqual([["person-2"]]);
    await act(async () => { pending.get("member-1")!({ status: 200, data: { personId: "person-1" }, error: "" }); });
    expect(open.mock.calls).toEqual([["person-2"]]);
  } finally {
    await act(async () => root.unmount());
    find.mockRestore();
    open.mockRestore();
    restore();
    await window.happyDOM.close();
  }
});
