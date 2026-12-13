import { act, createElement } from "react";
import { Window } from "happy-dom";
import { expect, test, vi } from "vitest";
import { installDom } from "./dom.ts";

vi.mock("../web/map.ts", () => ({
  MapView: class { destroy() {} },
}));

const summary = (personId: string, lowestAge: number) => ({
  personId,
  lowestAge,
  createdAt: 0,
  memberships: [],
  holds: [],
  blocks: { made: [], received: [] },
  privateApps: [],
});

test("a late answer for the previous person does not replace the person now shown", async () => {
  const window = new Window({ url: "http://localhost/" });
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator, location: window.location,
    history: window.history, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    CustomEvent: window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const { store } = await import("../web/store.ts");
  const { AppPage } = await import("../web/apps.tsx");

  const first = "11111111-1111-4111-8111-111111111111";
  const second = "22222222-2222-4222-8222-222222222222";
  const pending = new Map<string, (value: unknown) => void>();
  const person = vi.spyOn(store, "person").mockImplementation((id: string) =>
    new Promise(resolve => { pending.set(id, resolve as (value: unknown) => void); }) as ReturnType<typeof store.person>);

  const box = window.document.createElement("div");
  window.document.body.appendChild(box);
  const root = createRoot(box as unknown as HTMLElement);
  const show = async (id: string) => {
    store.page = { kind: "person", id };
    await act(async () => root.render(createElement(AppPage, { view: "PersonView" })));
  };
  try {
    await show(first);
    await show(second);
    expect(person.mock.calls.map(([id]) => id)).toEqual([first, second]);

    // The person now shown answers first, then the previous person's late answer lands.
    await act(async () => { pending.get(second)!({ status: 200, data: summary(second, 52), error: "" }); });
    expect(box.textContent).toContain("Lowest age 52");
    await act(async () => { pending.get(first)!({ status: 200, data: summary(first, 41), error: "" }); });
    expect(box.textContent).toContain("Lowest age 52");
    expect(box.textContent).not.toContain("Lowest age 41");
  } finally {
    await act(async () => root.unmount());
    person.mockRestore();
    restore();
    await window.happyDOM.close();
  }
});
