// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { GatheringPanel } from "../src/components/console/GatheringPanel.tsx";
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

const panel = (error?: string) => (
  <GatheringPanel
    view="PanelEmpty"
    formShown={false}
    rows={[]}
    venues={[]}
    error={error}
    onCreate={() => {}}
    onChoose={() => {}}
    onConfirm={() => {}}
  />
);
it("shows no empty alert for a blank error", () => {
  for (const error of ["", "   "]) {
    const host = show(panel(error));
    expect(host.querySelector("[role='alert']")).toBeNull();
  }
});
it("still shows a real error, trimmed", () => {
  const host = show(panel("  A gathering already occupies this month.  "));
  expect(host.querySelector("[role='alert']")?.textContent).toBe("A gathering already occupies this month.");
});
