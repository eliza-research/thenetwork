// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { initial as consoleNavInitial } from "../../core/src/generated/consoleNavigation.ts";
import { DrawerTabs } from "../src/components/console/DrawerTabs.tsx";

const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previous = environment.IS_REACT_ACT_ENVIRONMENT;
let root: Root | undefined;
function show(node: ReactNode) {
  act(() => { root?.unmount(); });
  document.body.replaceChildren();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => { root?.render(node); });
  return host;
}
beforeAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => { act(() => { root?.unmount(); }); root = undefined; document.body.replaceChildren(); });
afterAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = previous; });

const nav = {
  ...consoleNavInitial,
  viewer: { ...consoleNavInitial.viewer, known: true, appsHeld: 1, analyst: true, simRole: true },
  queues: { humanReview: true, reviewItems: true, requestsKnown: true },
  wantedTab: "ReviewTab" as const,
  drawerOpen: true,
};
const base = { nav, onChooseTab: () => {}, onToggleDrawer: () => {} };
it("shows no count beside a tab when the count is NaN or negative", () => {
  expect(show(<DrawerTabs {...base} counts={{ ReviewTab: { value: Number.NaN } }} />).textContent).not.toContain("NaN");
  expect(show(<DrawerTabs {...base} counts={{ ReviewTab: { value: -2 } }} />).textContent).not.toContain("-2");
});
it("still shows a real count beside its tab", () => {
  expect(show(<DrawerTabs {...base} counts={{ ReviewTab: { value: 3 } }} />).textContent).toContain("3");
});
