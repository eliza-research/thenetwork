// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { TraceWaterfall } from "../src/components/console/TraceWaterfall.tsx";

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

it("keeps the finite spans readable when one span has NaN timing", () => {
  const host = show(
    <TraceWaterfall
      spans={[
        { id: "a", name: "fetch", startMs: 0, durationMs: 100, status: "ok" },
        { id: "b", name: "broken", startMs: Number.NaN, durationMs: Number.NaN, status: "error" },
      ]}
    />,
  );
  expect(host.textContent).toContain("fetch");
  expect(host.textContent).toContain("100ms total");
  expect(host.textContent).not.toContain("NaN");
});
it("reads a negative duration as zero, not a negative readout", () => {
  const host = show(
    <TraceWaterfall spans={[{ id: "a", name: "fetch", startMs: 0, durationMs: -50, status: "ok" }]} />,
  );
  expect(host.textContent).not.toContain("-50ms");
  expect(host.textContent).toContain("0ms");
});
