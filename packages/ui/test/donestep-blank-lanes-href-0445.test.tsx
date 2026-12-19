// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { DoneStep } from "../src/components/DoneStep.tsx";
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

it("still links to the lanes page for a blank address", () => {
  for (const lanesHref of ["", "   "]) {
    const host = show(<DoneStep firstName="Ana" lanesHref={lanesHref} />);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/lanes");
  }
});
it("still uses a real address, trimmed", () => {
  const host = show(<DoneStep firstName="Ana" lanesHref=" /my-lanes " />);
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/my-lanes");
});
