// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { SimControlBar } from "../src/components/console/SimControlBar.tsx";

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
  running: false,
  onToggleRun: () => {},
  onStep: () => {},
  speed: "1x" as const,
  onSpeedChange: () => {},
  scenarios: [{ id: "s1", label: "Scenario one" }],
  scenarioId: "s1",
  onScenarioChange: () => {},
  responseMode: "canned" as const,
  onResponseModeChange: () => {},
  budgetSpentUsd: 1,
  budgetLimitUsd: 10,
  score: 5,
};
it("says violations unknown when the violation count is not a usable number", () => {
  const host = show(<SimControlBar {...base} safetyViolations={Number.NaN} />);
  expect(host.textContent).not.toContain("NaN");
  expect(host.textContent).toContain("violations unknown");
});
it("still reads a real violation count", () => {
  expect(show(<SimControlBar {...base} safetyViolations={0} />).textContent).toContain("Safe · 0");
  expect(show(<SimControlBar {...base} safetyViolations={2} />).textContent).toContain("2 violations");
  expect(show(<SimControlBar {...base} safetyViolations={-1} />).textContent).toContain("Safe · 0");
});
