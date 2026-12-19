// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { AuthMessageView } from "../src/components/AuthMessageView.tsx";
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

it("falls back to the view line for a blank text", () => {
  for (const text of ["", "   "]) {
    const host = show(<AuthMessageView app="Love" view="PageExpiredView" text={text} />);
    expect(host.textContent).toContain("Go back to the assistant and connect again.");
  }
});
it("still shows a provided text", () => {
  const host = show(<AuthMessageView app="Love" view="PageExpiredView" text="Custom line." />);
  expect(host.textContent).toContain("Custom line.");
  expect(host.textContent).not.toContain("Go back to the assistant and connect again.");
});
