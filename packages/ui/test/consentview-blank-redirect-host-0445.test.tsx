// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ConsentView } from "../src/components/ConsentView.tsx";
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

it("shows no return line for a blank return host", () => {
  for (const redirectHost of ["", "   "]) {
    const host = show(<ConsentView app="Career" rid="r_0123456789abcdefghijk" clientName="Claude" redirectHost={redirectHost} scopes={["apps:read"]} />);
    expect(host.textContent).not.toContain("Return to");
  }
});
it("still shows a real return host, trimmed", () => {
  const host = show(<ConsentView app="Career" rid="r_0123456789abcdefghijk" clientName="Claude" redirectHost=" claude.ai " scopes={["apps:read"]} />);
  expect(host.textContent).toContain("Return to claude.ai.");
});
