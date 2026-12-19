// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ProposeTray } from "../src/components/console/ProposeTray.tsx";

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
  phase: "TrayReady" as never,
  picks: [
    { id: "a", name: "Ana" },
    { id: "b", name: "Ben" },
  ],
  formShown: true,
  group: false,
  canPropose: true,
  minorPicked: false,
  categories: ["intro"],
  category: "intro",
  onCategoryChange: () => {},
  objective: "",
  onObjectiveChange: () => {},
  why: "",
  onWhyChange: () => {},
  onPropose: () => {},
  onPeek: () => {},
  onClear: () => {},
  onRemove: () => {},
};
it("proposes for 0 sparks when the spark count is not a usable number", () => {
  const host = show(<ProposeTray {...base} sparksLeft={Number.NaN} />);
  expect(host.textContent).not.toContain("NaN");
  expect(host.textContent).toContain("0 sparks");
  expect(show(<ProposeTray {...base} sparksLeft={-3} />).textContent).toContain("0 sparks");
});
it("still shows a real spark count", () => {
  expect(show(<ProposeTray {...base} sparksLeft={7} />).textContent).toContain("7 sparks");
});
