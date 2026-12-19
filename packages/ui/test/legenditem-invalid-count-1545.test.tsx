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

it("shows no count for a NaN count instead of NaN", () => {
  const host = show(<LegendItem label="Members" checked onCheckedChange={() => {}} count={Number.NaN} />);
  expect(host.textContent).toContain("Members");
  expect(host.textContent).not.toContain("NaN");
});
it("shows no count for a negative or fractional count", () => {
  const host = show(<LegendItem label="Members" checked onCheckedChange={() => {}} count={-3} />);
  expect(host.textContent).not.toContain("-3");
  const host2 = show(<LegendItem label="Members" checked onCheckedChange={() => {}} count={2.5} />);
  expect(host2.textContent).not.toContain("2.5");
});
it("still shows a whole non-negative count, including zero", () => {
  const host = show(<LegendItem label="Members" checked onCheckedChange={() => {}} count={0} />);
  expect(host.textContent).toContain("0");
});
