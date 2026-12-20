// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Segments } from "../src/components/console/Segments.tsx";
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

it("a blank option label falls back to the option value", () => {
  const host = show(
    <Segments
      aria-label="Granularity"
      options={[
        { value: "1h", label: "   " },
        { value: "1d", label: "Day" },
      ]}
    />,
  );
  expect(host.textContent).toContain("1h");
  expect(host.textContent).toContain("Day");
});
it("real labels are kept", () => {
  const host = show(
    <Segments
      aria-label="Granularity"
      options={[
        { value: "1h", label: "Hour" },
        { value: "1d", label: "Day" },
      ]}
    />,
  );
  expect(host.textContent).toContain("Hour");
  expect(host.textContent).not.toContain("1h");
});
