// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { initial } from "../../core/src/generated/consoleWorkspace.ts";
import { HeldItemCard } from "../src/components/console/HeldItemCard.tsx";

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

const base = {
  held: { ...initial.held, status: "HeldWaiting" as const },
  kind: "leak",
  who: "Maya Chen",
  text: "Jon works at the bakery on 5th Ave.",
  actionsShown: false,
  reason: "",
  onReasonChange: () => {},
  canRelease: false,
  canReject: false,
  onRelease: () => {},
  onReject: () => {},
};
it("says no reason given when the reasons are only whitespace", () => {
  expect(show(<HeldItemCard {...base} reasons="   " />).textContent).toContain("no reason given");
});
it("still shows a real reason", () => {
  expect(show(<HeldItemCard {...base} reasons="names a workplace" />).textContent).toContain("names a workplace");
});
