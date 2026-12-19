// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { FunnelChart } from "../src/components/console/FunnelChart.tsx";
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

it("reads an unusable stage count as zero", () => {
  const host = show(
    <FunnelChart
      steps={[
        { key: "entry", label: "Entry", count: Number.NaN },
        { key: "done", label: "Done", count: -3, comparisonCount: Number.POSITIVE_INFINITY },
      ]}
    />,
  );
  expect(host.textContent).not.toContain("NaN");
  expect(host.textContent).not.toContain("Infinity");
  expect(host.textContent).not.toContain("-3");
  expect(host.textContent).toContain("Entry");
  expect(host.textContent).toContain("0%");
});
it("still shows real stage counts", () => {
  const host = show(
    <FunnelChart
      steps={[
        { key: "entry", label: "Entry", count: 10 },
        { key: "done", label: "Done", count: 5 },
      ]}
    />,
  );
  expect(host.textContent).toContain("10");
  expect(host.textContent).toContain("50%");
});
