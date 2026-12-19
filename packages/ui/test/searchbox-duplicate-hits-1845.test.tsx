// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { SearchBox } from "../src/components/console/SearchBox.tsx";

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

const base = { value: "ma", groups: "NamesAndPlaces" as const, onValueChange: () => {}, onPick: () => {} };
it("offers a duplicated hit once, not twice", () => {
  show(<SearchBox {...base} hits={[{ key: "m1", label: "Maya Chen" }, { key: "m1", label: "Maya Chen" }, { key: "n1", label: "Manhattan Valley" }]} />);
  const options = [...document.body.querySelectorAll('[role="option"]')].map((option) => option.textContent);
  expect(options).toEqual(["Maya Chen", "Manhattan Valley"]);
  expect(document.body.textContent).toContain("2 results");
});
it("still offers every distinct hit", () => {
  show(<SearchBox {...base} hits={[{ key: "m1", label: "Maya Chen" }, { key: "m2", label: "Maya Chen" }]} />);
  expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(2);
});
