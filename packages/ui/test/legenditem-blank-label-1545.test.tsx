// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { LegendItem } from "../src/components/console/Legend.tsx";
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

it("a blank label still names the layer", () => {
  const host = show(<LegendItem label="   " checked onCheckedChange={() => {}} />);
  expect(host.textContent).toContain("Layer");
});
it("a real label is kept", () => {
  const host = show(<LegendItem label="Members" checked onCheckedChange={() => {}} count={3} />);
  expect(host.textContent).toContain("Members");
  expect(host.textContent).not.toContain("Layer");
});
