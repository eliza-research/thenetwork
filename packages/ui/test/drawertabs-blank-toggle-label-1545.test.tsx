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
it("blank labels fall back to Drawer and Collapse", () => {
  const host = show(<DrawerTabs {...base} aria-label="   " collapseLabel=" " />);
  expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("Drawer");
  expect(host.querySelector('[aria-label="Collapse"]')).not.toBeNull();
});
it("real labels are kept", () => {
  const host = show(<DrawerTabs {...base} aria-label="Console drawer" collapseLabel="Hide drawer" />);
  expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("Console drawer");
  expect(host.querySelector('[aria-label="Hide drawer"]')).not.toBeNull();
});
