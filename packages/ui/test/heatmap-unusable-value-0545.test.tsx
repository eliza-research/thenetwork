// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { HeatmapGrid } from "../src/components/console/HeatmapGrid.tsx";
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

it("reads an unusable cell value as zero", () => {
  const host = show(
    <HeatmapGrid
      dayLabels={["Mon"]}
      metrics={[{ key: "signups", label: "Signups", values: [[Number.NaN, Number.POSITIVE_INFINITY, -2, 5]] }]}
    />,
  );
  const labels = [...host.querySelectorAll("[role='gridcell']")].map((cell) => cell.getAttribute("aria-label"));
  expect(labels.slice(0, 4)).toEqual(["Mon 00:00: 0", "Mon 01:00: 0", "Mon 02:00: 0", "Mon 03:00: 5"]);
  expect(host.textContent).not.toContain("NaN");
  expect(host.textContent).not.toContain("Infinity");
  expect(host.textContent).toContain("Mon 03:00");
});
