// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { CohortMatrix } from "../src/components/console/CohortMatrix.tsx";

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

const rows = [{ key: "c1", label: "Jan", size: 2, retention: [0.5] }];

it("masks a small cohort when minCohortSize is NaN instead of showing its retention", () => {
  const host = show(<CohortMatrix columns={["D1"]} rows={rows} minCohortSize={Number.NaN} />);
  expect(host.textContent).not.toContain("50%");
  expect(host.textContent).toContain("<5");
});
it("masks a small cohort when minCohortSize is zero", () => {
  const host = show(<CohortMatrix columns={["D1"]} rows={rows} minCohortSize={0} />);
  expect(host.textContent).not.toContain("50%");
});
it("still shows retention for a cohort at a usable threshold", () => {
  const host = show(<CohortMatrix columns={["D1"]} rows={[{ key: "c1", label: "Jan", size: 9, retention: [0.5] }]} minCohortSize={5} />);
  expect(host.textContent).toContain("50%");
});
